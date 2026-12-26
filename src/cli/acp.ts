// src/cli/acp.ts
// serve Coral ACP over stdio without loading the interactive TUI

import { Readable, Writable } from 'node:stream'
import { parseCliArgs } from './args.js'
import * as acp from '@agentclientprotocol/sdk/unstable'
import { normalizeOllamaHost } from '../ollama/host.js'
import { boundedDiagnostic } from '../acp/errors.js'

export interface CoralAcpCliOptions
{
  host: string
  model?: string
  think?: boolean
}

interface CoralAcpCliDependencies
{
  // onStarted marks the point after which a failure is not a startup failure
  serve?: (options: CoralAcpCliOptions, onStarted: () => void) => Promise<void>
  writeStderr?: (text: string) => void
}

export async function serveAcpStdio(
  options: CoralAcpCliOptions,
  onStarted: () => void = () =>
  {}
): Promise<void>
{
  const { CoralAcpController } = await import('../acp/controller.js')
  const controller = new CoralAcpController(options)
  const app = controller.createApp()
  // node's adapter types are wider than ACP's byte-only NDJSON contract
  const output = Writable.toWeb(
    process.stdout
  ) as unknown as WritableStream<Uint8Array>
  const input = Readable.toWeb(
    process.stdin
  ) as unknown as ReadableStream<Uint8Array>
  // a client that stopped reading must not hold a closed connection open
  const sink = output.getWriter()
  const closedError = new Error('ACP connection closed')
  let outputReleased = false
  // the stream runs one write at a time. racing them against one shared promise
  // would keep a reaction for every message until the connection ends
  let failWrite: (error: Error) => void = () =>
  {}
  const releaseOutput = () =>
  {
    outputReleased = true
    failWrite(closedError)
  }
  const boundedOutput = new WritableStream<Uint8Array>({
    write: (chunk) =>
      new Promise<void>((resolve, reject) =>
      {
        if (outputReleased) return reject(closedError)
        failWrite = reject
        sink.write(chunk).then(resolve, reject)
      }),
  })
  const stream = acp.ndJsonStream(boundedOutput, input)
  const connection = app.connect(stream)
  connection.signal.addEventListener('abort', releaseOutput, { once: true })
  onStarted()
  const abortForSignal = (): void => connection.close()
  process.once('SIGINT', abortForSignal)
  process.once('SIGTERM', abortForSignal)
  // the client's terminal closed or its ssh session dropped. that sends SIGHUP
  // twice, so it stays handled until the turn is saved
  process.on('SIGHUP', abortForSignal)

  try
  {
    await connection.closed
    // a client that left is an ordinary end; an oversized message is not
    const { reason } = connection.signal
    if (reason instanceof acp.MessageTooLargeError) throw reason
  }
  finally
  {
    releaseOutput()
    process.off('SIGINT', abortForSignal)
    process.off('SIGTERM', abortForSignal)
    try
    {
      await controller.shutdown()
    }
    finally
    {
      process.off('SIGHUP', abortForSignal)
      // unread bytes on stdout keep Node alive after shutdown; an unref'd
      // timer exits only if stdout still blocks the loop
      if (process.stdout.writableLength > 0)
      {
        setTimeout(() => process.exit(), 50).unref()
      }
    }
  }
}

export async function runAcpCli(
  input: string[] | CoralAcpCliOptions,
  dependencies: CoralAcpCliDependencies = {}
): Promise<number>
{
  const writeStderr =
    dependencies.writeStderr ?? ((text: string) => process.stderr.write(text))
  let started = false
  try
  {
    const result = Array.isArray(input)
      ? parseCliArgs(['acp', ...input])
      : { kind: 'acp' as const, options: input }
    if (result.kind === 'exit') return result.code
    const parsed = result.options
    const model = parsed.model?.trim()
    if (parsed.model !== undefined && !model)
    {
      throw new Error('model must be nonempty')
    }
    await (dependencies.serve ?? serveAcpStdio)(
      {
        host: normalizeOllamaHost(parsed.host),
        ...(model ? { model } : {}),
        ...(parsed.think === false ? { think: false } : {}),
      },
      () =>
      {
        started = true
      }
    )
    return 0
  }
  catch (error)
  {
    // a shutdown save failure after serving is not a startup failure
    writeStderr(
      started
        ? `Coral ACP failed at exit: ${boundedDiagnostic(error)}\n`
        : `Cannot start Coral ACP: ${boundedDiagnostic(error)}\n`
    )
    return 1
  }
}
