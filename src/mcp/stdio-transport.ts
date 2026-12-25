// src/mcp/stdio-transport.ts
// bounded stdio JSON-RPC transport

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import process from 'node:process'
import { PassThrough, type Stream } from 'node:stream'
import {
  deserializeMessage,
  serializeMessage,
} from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { toError } from '../utils/errors.js'

const MAX_MCP_MESSAGE_BYTES = 16 * 1024 * 1024
const MAX_MCP_BUFFER_CHUNKS = 8_192

// time a server gets to exit after stdin closes, & again after SIGTERM
const CLOSE_GRACE_MS = 2_000
const KILL_WAIT_MS = 500
const EXIT_POLL_MS = 25

// time output may keep arriving after the server exits while a helper still
// holds its pipes
const OUTPUT_DRAIN_MS = 200

class McpTransportLimitError extends Error
{}

interface CoralStdioServerParameters
{
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

// every started server that is not known to be gone yet
const liveServers = new Set<ChildProcessWithoutNullStreams>()

// a server in its own group outlives Coral, so an exit that skips close()
// still has to end it
process.on('exit', () =>
{
  for (const child of liveServers) signalServer(child, 'SIGKILL')
})

function hasExited(child: ChildProcessWithoutNullStreams): boolean
{
  return child.exitCode !== null || child.signalCode !== null
}

// signal the server & every helper it started; false once none is left.
// signal 0 only checks, and Windows has no group, so only the server counts
function signalServer(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals | 0
): boolean
{
  if (process.platform === 'win32' && hasExited(child)) return false
  try
  {
    if (process.platform !== 'win32') process.kill(-child.pid!, signal)
    else if (signal !== 0) child.kill(signal)
    return true
  }
  catch (error)
  {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function waitUntil(
  done: () => boolean,
  timeoutMs: number
): Promise<boolean>
{
  const deadline = Date.now() + timeoutMs
  while (!done())
  {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS))
  }
  return true
}

// close stdin, then SIGTERM & SIGKILL whatever is left of the group. a group id
// is not reused while a member is alive, and nothing is signaled after that
async function stopServer(
  child: ChildProcessWithoutNullStreams
): Promise<void>
{
  const isGone = () => !signalServer(child, 0)
  child.stdin.end()
  await waitUntil(() => hasExited(child), CLOSE_GRACE_MS)
  if (
    signalServer(child, 'SIGTERM') &&
    !(await waitUntil(isGone, CLOSE_GRACE_MS))
  )
  {
    signalServer(child, 'SIGKILL')
    await waitUntil(isGone, KILL_WAIT_MS)
  }
  liveServers.delete(child)
}

// retain pipe chunks until a complete line is available, then copy once
class JsonLineBuffer
{
  private chunks: Buffer[] = []
  private scanIndex = 0
  private totalBytes = 0

  append(chunk: Buffer): void
  {
    if (chunk.length === 0) return
    this.chunks.push(chunk)
    this.totalBytes += chunk.length
    if (this.chunks.length > MAX_MCP_BUFFER_CHUNKS)
    {
      throw new McpTransportLimitError(
        `MCP message exceeds ${MAX_MCP_BUFFER_CHUNKS} fragment buffer limit`
      )
    }
  }

  readMessage(): JSONRPCMessage | null
  {
    for (let index = this.scanIndex; index < this.chunks.length; index++)
    {
      const chunk = this.chunks[index]!
      const newline = chunk.indexOf(10)
      if (newline < 0) continue

      let lineBytes = newline
      for (let prefix = 0; prefix < index; prefix++)
      {
        lineBytes += this.chunks[prefix]!.length
      }
      if (lineBytes > MAX_MCP_MESSAGE_BYTES)
      {
        throw new McpTransportLimitError(
          `MCP message exceeds ${MAX_MCP_MESSAGE_BYTES} byte protocol limit`
        )
      }

      const line = Buffer.allocUnsafe(lineBytes)
      let offset = 0
      for (let prefix = 0; prefix < index; prefix++)
      {
        offset += this.chunks[prefix]!.copy(line, offset)
      }
      chunk.copy(line, offset, 0, newline)

      const remainder = chunk.subarray(newline + 1)
      const trailing = this.chunks.slice(index + 1)
      this.chunks = remainder.length > 0 ? [remainder, ...trailing] : trailing
      this.totalBytes -= lineBytes + 1
      this.scanIndex = 0

      return deserializeMessage(line.toString('utf8').replace(/\r$/, ''))
    }

    this.scanIndex = this.chunks.length
    if (this.totalBytes > MAX_MCP_MESSAGE_BYTES)
    {
      throw new McpTransportLimitError(
        `MCP message exceeds ${MAX_MCP_MESSAGE_BYTES} byte protocol limit`
      )
    }
    return null
  }

  clear(): void
  {
    this.chunks = []
    this.scanIndex = 0
    this.totalBytes = 0
  }
}

// match the SDK stdio lifecycle while bounding message buffers
export class CoralStdioClientTransport implements Transport
{
  private readonly params: CoralStdioServerParameters
  private readonly readBuffer = new JsonLineBuffer()
  private readonly stderrStream = new PassThrough()
  private child?: ChildProcessWithoutNullStreams
  private acceptingStdout = true
  private shutdownPromise?: Promise<void>

  // the protocol violation that made this transport stop its server
  failure?: Error

  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: <T extends JSONRPCMessage>(message: T) => void

  constructor(params: CoralStdioServerParameters)
  {
    this.params = params
  }

  get stderr(): Stream
  {
    return this.stderrStream
  }

  get pid(): number | null
  {
    return this.shutdownPromise ? null : (this.child?.pid ?? null)
  }

  async start(): Promise<void>
  {
    if (this.child || this.shutdownPromise)
    {
      throw new Error('MCP stdio transport already started')
    }

    await new Promise<void>((resolve, reject) =>
    {
      const child = spawn(this.params.command, this.params.args, {
        cwd: this.params.cwd,
        env: this.params.env,
        // own group & session: signals reach its helpers, & it has no terminal
        detached: process.platform !== 'win32',
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.child = child
      if (child.pid !== undefined) liveServers.add(child)

      child.once('error', (error) =>
      {
        reject(error)
        this.onerror?.(error)
      })
      child.once('spawn', resolve)
      child.once('exit', () =>
      {
        // 'close' waits for helpers that inherited the pipes, so end those too
        const drain = setTimeout(() =>
        {
          child.stdout.destroy()
          child.stderr.destroy()
        }, OUTPUT_DRAIN_MS)
        child.once('close', () => clearTimeout(drain))
        void this.shutdown()
      })
      child.once('close', () => this.onclose?.())
      child.stdin.on('error', (error) => this.onerror?.(error))
      child.stdout.on('data', (chunk: Buffer) => this.handleStdout(chunk))
      child.stdout.on('error', (error) => this.onerror?.(error))
      child.stderr.pipe(this.stderrStream)
    })
  }

  // every caller waits for the same shutdown, which ends w/ the whole group gone
  close(): Promise<void>
  {
    this.acceptingStdout = false
    this.readBuffer.clear()
    return this.shutdown()
  }

  send(message: JSONRPCMessage): Promise<void>
  {
    return new Promise((resolve, reject) =>
    {
      const stdin = this.child?.stdin
      if (!stdin || this.shutdownPromise)
      {
        reject(new Error('MCP stdio transport is not connected'))
        return
      }
      // unlike 'drain', the callback also runs when the pipe dies first
      stdin.write(serializeMessage(message), (error) =>
      {
        if (error) reject(error)
        else if (stdin.destroyed)
        {
          reject(new Error('MCP server closed its input'))
        }
        else resolve()
      })
    })
  }

  // a server that exits by itself still leaves its helpers to stop
  private shutdown(): Promise<void>
  {
    this.shutdownPromise ??=
      this.child?.pid === undefined ? Promise.resolve() : stopServer(this.child)
    return this.shutdownPromise
  }

  private handleStdout(chunk: Buffer): void
  {
    if (!this.acceptingStdout) return
    try
    {
      this.readBuffer.append(chunk)
    }
    catch (error)
    {
      this.failTransport(toError(error))
      return
    }

    while (this.acceptingStdout)
    {
      try
      {
        const message = this.readBuffer.readMessage()
        if (!message) return
        this.onmessage?.(message)
      }
      catch (error)
      {
        const normalized = toError(error)
        if (normalized instanceof McpTransportLimitError)
        {
          this.failTransport(normalized)
          return
        }
        this.onerror?.(normalized)
      }
    }
  }

  private failTransport(error: Error): void
  {
    this.acceptingStdout = false
    this.readBuffer.clear()
    this.failure = error
    this.onerror?.(error)
    void this.close()
  }
}
