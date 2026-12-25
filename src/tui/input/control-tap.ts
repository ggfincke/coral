// src/tui/input/control-tap.ts
// forward & repair the terminal packets Ink 8 drops or splits

import { EventEmitter } from 'node:events'
import {
  isMouseOrFocusPacket,
  joinHeldTail,
  tokenizeTerminalChunk,
} from './terminal-input.js'

// * process-wide because Ink reads one stdin; useCoralInput and
// useTerminalModes subscribe here for packets Ink no longer emits
export const terminalControlEvents = new EventEmitter()

// Ink flushes a pending escape as keys after 20ms, so an older held tail
// belongs to no packet
const PENDING_TAIL_MS = 20

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
/* eslint-disable no-control-regex */
// xterm's modified-key form, which tmux sends by default & Ink drops
const XTERM_KEY_RE = /\x1b\[27;(\d+);(\d+)~/g
// a read can end inside a paste marker or a modified key
const KEY_TAIL_RE = /\x1b\[(?:20{0,2}|27(?:;\d*){0,2})?$/
const PASTE_END_TAIL_RE = /\x1b(?:\[(?:2(?:01?)?)?)?$/
/* eslint-enable no-control-regex */

// * Ink flushes a paste start cut after `ESC[`, `ESC[2` or `ESC[20` as keys, &
// the pasted text could then answer an approval, so cut tails wait here
function createPacketRepair(): (text: string) => string
{
  let held = ''
  let heldAt = 0
  let inPaste = false

  return (text) =>
  {
    let rest = inPaste ? held + text : joinHeldTail(held, text, heldAt)
    let repaired = ''
    for (;;)
    {
      const marker = inPaste ? PASTE_END : PASTE_START
      const at = rest.indexOf(marker)
      const run = at < 0 ? rest : rest.slice(0, at + marker.length)
      // pasted bytes stay as they are; keys become the CSI-u form Ink keeps
      repaired += inPaste ? run : run.replace(XTERM_KEY_RE, '\x1b[$2;$1u')
      if (at < 0) break
      rest = rest.slice(run.length)
      inPaste = !inPaste
    }

    const tail = inPaste ? PASTE_END_TAIL_RE : KEY_TAIL_RE
    held = tail.exec(rest)?.[0] ?? ''
    heldAt = Date.now()
    return repaired.slice(0, repaired.length - held.length)
  }
}

// wrap the stdin handed to render() so every chunk Ink reads is also scanned;
// a Proxy keeps listeners & raw mode on the real stream
export function tapTerminalControls(
  stdin: NodeJS.ReadStream
): NodeJS.ReadStream
{
  let pending = ''
  let pendingAt = 0
  let inPaste = false
  const repair = createPacketRepair()
  const read = (size?: number): string | null =>
  {
    const chunk: unknown = stdin.read(size)
    if (chunk === null) return null
    const text = repair(String(chunk))
    if (!text) return read(size)

    const now = Date.now()
    if (now - pendingAt > PENDING_TAIL_MS) pending = ''
    const parsed = tokenizeTerminalChunk(text, pending)
    pending = parsed.pending
    pendingAt = now
    for (const token of parsed.tokens)
    {
      if (token === PASTE_START)
      {
        inPaste = true
        continue
      }
      if (token === PASTE_END)
      {
        inPaste = false
        continue
      }
      if (!inPaste && isMouseOrFocusPacket(token))
      {
        terminalControlEvents.emit('packet', token)
      }
    }
    // hold a trailing ESC (including a 1-byte read) for 20ms so mouse/focus
    // packets split right after ESC reassemble without affecting Escape in Ink
    if (!inPaste && !pending && text.endsWith('\x1b')) pending = '\x1b'
    return text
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
