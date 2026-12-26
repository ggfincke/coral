// src/tui/shell/terminal-prefs.ts
// read terminal opt-outs & opt-ins from env, and ask it for its background

import chalk from 'chalk'

export interface TerminalEnv
{
  readonly [key: string]: string | undefined
}

const TRUTHY_VALUES = new Set(['1', 'true', 'yes'])

// NO_COLOR non-empty OR FORCE_COLOR === '0' disables color output
export function noColorRequested(env?: TerminalEnv): boolean
{
  const source = env ?? process.env
  const noColor = source.NO_COLOR
  if (noColor !== undefined && noColor !== '')
  {
    return true
  }
  return source.FORCE_COLOR === '0'
}

// CORAL_REDUCED_MOTION truthy OR TERM === 'dumb' asks for calmer rendering
export function prefersReducedMotion(env?: TerminalEnv): boolean
{
  const source = env ?? process.env
  const reduced = source.CORAL_REDUCED_MOTION
  if (reduced !== undefined && TRUTHY_VALUES.has(reduced.toLowerCase()))
  {
    return true
  }
  return source.TERM === 'dumb'
}

// explicit opt-in gate for the kitty keyboard protocol; never on by default
export function kittyKeyboardOptIn(env?: TerminalEnv): boolean
{
  const source = env ?? process.env
  return source.CORAL_KITTY_KEYBOARD === '1'
}

// OSC 8 file hyperlinks are strictly opt-in; string-width already treats the
// wrappers as zero-width so wrapping math stays correct when enabled. over ssh
// a file URL would open on the machine that shows the link
export function hyperlinksRequested(env?: TerminalEnv): boolean
{
  const source = env ?? process.env
  return source.CORAL_HYPERLINKS === '1' && !source.SSH_CONNECTION
}

// most terminals answer in a few ms; a far ssh host needs a round trip
const BACKGROUND_WAIT_MS = 300
// past this no reply is still on its way, so every byte is a key again
const LATE_REPLY_MS = 5_000
// OSC 11 asks for the background. terminals answer in order & nearly all
// answer the device query, so its reply ends the wait when OSC 11 is ignored
const BACKGROUND_QUERY = '\x1b]11;?\x1b\\\x1b[c'
/* eslint-disable no-control-regex */
const BACKGROUND_REPLY_RE = /\x1b\]11;(rgba?:[\da-f/]+)(?:\x07|\x1b\\)/i
const DEVICE_REPLY_RE = /\x1b\[\?[\d;]*c/
const REPLIES_RE = new RegExp(
  `${BACKGROUND_REPLY_RE.source}|${DEVICE_REPLY_RE.source}`,
  'gi'
)
// a read can end inside a reply
const REPLY_HEAD_RE =
  /\x1b(?:\](?:1(?:1(?:;[a-z]{0,4}(?::[\da-f/]*\x1b?)?)?)?)?|\[(?:\?[\d;]*)?)$/i
/* eslint-enable no-control-regex */

// perceived brightness of an X11 color such as `rgb:ffff/ffff/ffff`
function isLightColor(color: string): boolean
{
  const [r = 0, g = 0, b = 0] = color
    .slice(color.indexOf(':') + 1)
    .split('/')
    .map((hex) => parseInt(hex, 16) / (16 ** hex.length - 1))
  return 0.299 * r + 0.587 * g + 0.114 * b > 0.5
}

// * a reply that misses the wait would be typed into the message box, so the
// stdin Ink gets drops it. a Proxy keeps listeners & raw mode on the real one
function dropLateReplies(stdin: NodeJS.ReadStream): NodeJS.ReadStream
{
  const end = Date.now() + LATE_REPLY_MS
  let held = ''
  // a lone ESC is the Escape key, so it is passed on & not held
  let escPassed = false
  const strip = (text: string): string =>
  {
    const joined = (escPassed ? '\x1b' : '') + held + text
    const late = Date.now() > end
    const kept = late ? joined : joined.replace(REPLIES_RE, '')
    const head = late ? '' : (REPLY_HEAD_RE.exec(kept)?.[0] ?? '')
    const keys = kept.slice(0, kept.length - head.length)
    // the ESC passed on earlier is no new key unless a reply took it
    const taken = !late && joined.search(REPLIES_RE) === 0
    const passed = escPassed && !taken ? 1 : 0
    if (passed && !keys)
    {
      held = head.slice(1)
      return ''
    }
    held = head
    escPassed = !late && keys.endsWith('\x1b')
    return keys.slice(passed)
  }
  const read = (size?: number): string | null =>
  {
    for (;;)
    {
      const chunk: unknown = stdin.read(size)
      if (chunk === null) return null
      const text = strip(String(chunk))
      if (text) return text
    }
  }

  return new Proxy(stdin, {
    get(target, property)
    {
      if (property === 'read') return read
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// ask whether the terminal has a light background, before Ink owns stdin; Ink
// must get the returned stdin, & keys typed during the wait are put back
export async function askLightBackground(
  stdin: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
  waitMs = BACKGROUND_WAIT_MS
): Promise<{ light: boolean; stdin: NodeJS.ReadStream }>
{
  // w/ 16 colors or none, every theme draws the terminal's own palette
  if (chalk.level < 2) return { light: false, stdin }

  const wasRaw = stdin.isRaw
  // latin1 keeps typed bytes as they are, even half a character
  let seen = ''
  stdin.ref()
  // cooked mode would echo the reply & hold it until Enter
  stdin.setRawMode(true)
  await new Promise<void>((resolve) =>
  {
    const finish = () =>
    {
      clearTimeout(timer)
      stdin.off('readable', collect)
      resolve()
    }
    const collect = () =>
    {
      let chunk: Buffer | null
      while ((chunk = stdin.read() as Buffer | null) !== null)
        seen += chunk.toString('latin1')
      if (DEVICE_REPLY_RE.test(seen)) finish()
    }
    const timer = setTimeout(finish, waitMs)
    stdin.on('readable', collect)
    stdout.write(BACKGROUND_QUERY)
  })
  stdin.unref()

  const color = BACKGROUND_REPLY_RE.exec(seen)?.[1]
  const answered = color !== undefined && DEVICE_REPLY_RE.test(seen)
  // a reply still on its way would be echoed in cooked mode, so raw mode stays
  // on for Ink; Node restores the terminal if Coral exits first
  if (answered) stdin.setRawMode(wasRaw)
  const typed = seen.replace(REPLIES_RE, '')
  if (typed) stdin.unshift(Buffer.from(typed, 'latin1'))
  return {
    light: color !== undefined && isLightColor(color),
    stdin: answered ? stdin : dropLateReplies(stdin),
  }
}
