// src/utils/clipboard.ts
// write text to the system clipboard w/ OSC 52 reach across ssh & tmux

import { spawn } from 'node:child_process'
import { platform } from 'node:os'
import { toErrorMessage } from './errors.js'
import { childProcessEnv } from './process.js'

// what is known to have taken the text: tmux & the terminal accept a copy
// w/o saying whether it reached the system clipboard
export type ClipboardTarget = 'clipboard' | 'tmux' | 'terminal'

type TransportResult = { ok: true } | { ok: false; error: string }

// via names the transport that accepted the payload, for diagnosable feedback
export type ClipboardResult =
  | { ok: true; via: string; target: ClipboardTarget }
  | { ok: false; error: string }

interface ClipboardCommand
{
  file: string
  args: string[]
}

// ordered candidate commands per platform; the first one that works is used
function clipboardCommands(): ClipboardCommand[]
{
  switch (platform())
  {
    case 'darwin':
      return [{ file: 'pbcopy', args: [] }]
    case 'win32':
      return [{ file: 'clip', args: [] }]
    // linux/bsd — try wayland, then the two common X11 utilities
    default:
      return [
        { file: 'wl-copy', args: [] },
        { file: 'xclip', args: ['-selection', 'clipboard'] },
        { file: 'xsel', args: ['--clipboard', '--input'] },
      ]
  }
}

// a missing binary says less than a real failure, so its error is not reported
function isMissingCommand(error: string): boolean
{
  return /ENOENT/.test(error)
}

// a command that never exits must not hold the turn or shutdown
const COMMAND_TIMEOUT_MS = 5_000
// how long a failed command's error text may trail its exit
const STDERR_GRACE_MS = 250

// pipe text into one clipboard command; resolves ok on a clean exit. wl-copy,
// xclip, & xsel leave a server behind that holds inherited pipes open, so
// this settles on exit & never waits for close
function pipeToCommand(
  command: ClipboardCommand,
  text: string,
  signal?: AbortSignal
): Promise<TransportResult>
{
  return new Promise((resolve) =>
  {
    const child = spawn(command.file, command.args, {
      env: childProcessEnv(),
      stdio: ['pipe', 'ignore', 'pipe'],
      timeout: COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      signal,
    })
    let stderr = ''
    let settled = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const settle = (result: TransportResult): void =>
    {
      settled = true
      clearTimeout(grace)
      child.stdin?.destroy()
      child.stderr?.destroy()
      resolve(result)
    }

    child.on('error', (err) =>
      settle({ ok: false, error: toErrorMessage(err) })
    )
    child.stderr?.on('data', (chunk) =>
    {
      stderr += String(chunk)
    })
    child.on('exit', (code, killedBy) =>
    {
      if (settled) return
      if (code === 0)
      {
        settle({ ok: true })
        return
      }
      const reason = killedBy
        ? `${command.file} was stopped by ${killedBy}`
        : `exited with code ${code}`
      const fail = (): void =>
        settle({ ok: false, error: stderr.trim() || reason })
      grace = setTimeout(fail, STDERR_GRACE_MS)
      child.once('close', fail)
    })

    // swallow EPIPE when the command never spawned (ENOENT already reported)
    child.stdin?.on('error', () =>
    {})
    child.stdin?.end(text)
  })
}

export interface ClipboardEnv
{
  TMUX?: string
  SSH_CONNECTION?: string
  LC_TERMINAL?: string
}

export function encodeOsc52(text: string): string
{
  return `\u001b]52;c;${Buffer.from(text, 'utf-8').toString('base64')}\u0007`
}

const ESC = '\u001b'

// tmux consumes raw escapes, so passthrough wraps them in a DCS frame w/ every
// inner ESC doubled
export function wrapOsc52ForTmux(sequence: string): string
{
  return `${ESC}Ptmux;${sequence.split(ESC).join(ESC + ESC)}${ESC}\\`
}

export function inTmux(env: ClipboardEnv): boolean
{
  return Boolean(env.TMUX)
}

export function overSsh(env: ClipboardEnv): boolean
{
  return Boolean(env.SSH_CONNECTION)
}

// iTerm2 crashes on `tmux load-buffer -w`, so the system-copy flag is dropped
export function isItermTerminal(env: ClipboardEnv): boolean
{
  return env.LC_TERMINAL === 'iTerm2'
}

export function tmuxLoadBufferArgs(env: ClipboardEnv): string[]
{
  return isItermTerminal(env)
    ? ['load-buffer', '-']
    : ['load-buffer', '-w', '-']
}

// write an escape sequence straight to the terminal; optimistic-ok since most
// terminals silently ignore unsupported sequences
function writeToStdout(sequence: string): Promise<TransportResult>
{
  return new Promise((resolve) =>
  {
    const out = process.stdout
    if (!out.writable)
    {
      resolve({ ok: false, error: 'stdout not writable' })
      return
    }
    out.write(sequence, (error) =>
    {
      if (error)
      {
        resolve({ ok: false, error: toErrorMessage(error) })
        return
      }
      resolve({ ok: true })
    })
  })
}

// try each native clipboard command until one takes the text
async function copyWithNativeCommand(
  text: string,
  signal?: AbortSignal
): Promise<ClipboardResult>
{
  let error = 'no clipboard command available'
  for (const command of clipboardCommands())
  {
    const result = await pipeToCommand(command, text, signal)
    if (result.ok) return { ok: true, via: command.file, target: 'clipboard' }
    if (signal?.aborted) break
    if (!isMissingCommand(result.error)) error = result.error
  }
  return { ok: false, error }
}

// copy text to the clipboard trying transports in reliability order:
// tmux buffer -> local natives -> OSC 52 (bare or tmux-wrapped)
export async function copyToClipboard(
  text: string,
  signal?: AbortSignal
): Promise<ClipboardResult>
{
  const env = process.env as ClipboardEnv
  const cancelled = { ok: false, error: 'cancelled' } as const

  // inside tmux, load-buffer feeds the server buffer & w/ -w the terminal too;
  // w/o -w only tmux has the text, so the system transports still run
  let tmuxCopy: ClipboardResult | undefined
  if (inTmux(env))
  {
    const args = tmuxLoadBufferArgs(env)
    const result = await pipeToCommand({ file: 'tmux', args }, text, signal)
    if (result.ok)
      tmuxCopy = { ok: true, via: 'tmux load-buffer', target: 'tmux' }
    if (tmuxCopy && !isItermTerminal(env)) return tmuxCopy
    if (signal?.aborted) return cancelled
  }

  // local runs trust native binaries first; remote runs skip straight to
  // escape-sequence transports because the binaries would target the wrong host
  let error = 'clipboard binaries unavailable over ssh'
  if (!overSsh(env))
  {
    const native = await copyWithNativeCommand(text, signal)
    if (native.ok) return native
    if (signal?.aborted) return cancelled
    error = native.error
  }

  // escape-sequence fallback: bare OSC 52 normally; DCS-wrapped so tmux
  // forwards it to the outer terminal intact when allow-passthrough is on
  const wrapped = inTmux(env)
  const sequence = encodeOsc52(text)
  const sent = await writeToStdout(
    wrapped ? wrapOsc52ForTmux(sequence) : sequence
  )
  if (tmuxCopy) return tmuxCopy
  if (!sent.ok) return { ok: false, error }
  const via = wrapped ? 'OSC 52 (tmux passthrough)' : 'OSC 52'
  return { ok: true, via, target: 'terminal' }
}
