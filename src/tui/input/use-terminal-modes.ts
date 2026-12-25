// src/tui/input/use-terminal-modes.ts
// own terminal modes, focus reporting, and suspension for the App lifetime

import type { EventEmitter } from 'node:events'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useApp, useStdin, useStdout } from 'ink'
import {
  joinHeldTail,
  tokenizeTerminalChunk,
  toInputEvent,
} from './terminal-input.js'
import { terminalControlEvents } from './control-tap.js'

const ENABLE_MOUSE = '\x1b[?1000h\x1b[?1006h'
const DISABLE_MOUSE = '\x1b[?1006l\x1b[?1000l'
const DISABLE_MODES = '\x1b[?1004l\x1b[?1006l\x1b[?1000l'

// tmux w/ `extended-keys on` sends Shift+Enter only to a program that asks
const ENABLE_EXTENDED_KEYS = '\x1b[>4;1m'
const DISABLE_EXTENDED_KEYS = '\x1b[>4;0m'

const KEEP_ALIVE_MS = 60_000

const nextMacrotask = () =>
  new Promise<void>((resolve) => setImmediate(resolve))

export function useTerminalModes({
  enableMouseTracking,
}: {
  enableMouseTracking: boolean
}): {
  focused: boolean | null
  suspendTerminal: (callback: () => Promise<void>) => Promise<void>
}
{
  const { suspendTerminal: suspendInk } = useApp()
  // ink 8 types stdout as a bare WritableStream; render() still uses process.stdout
  const stdout = useStdout().stdout as typeof process.stdout
  const { stdin, internal_eventEmitter, setBracketedPasteMode } =
    useStdin() as unknown as {
      stdin: NodeJS.ReadStream
      internal_eventEmitter: EventEmitter
      setBracketedPasteMode: (isEnabled: boolean) => void
    }
  const [focused, setFocused] = useState<boolean | null>(null)
  const mountedRef = useRef(false)
  const suspendedRef = useRef(false)
  const suspendJobRef = useRef<(() => void) | null>(null)

  const writeModes = useCallback(
    (enabled: boolean) =>
    {
      if (!stdout.isTTY || !stdout.writable) return
      stdout.write(
        enabled
          ? (enableMouseTracking ? ENABLE_MOUSE : DISABLE_MOUSE) + '\x1b[?1004h'
          : DISABLE_MODES
      )
      if (process.env.TMUX)
      {
        stdout.write(enabled ? ENABLE_EXTENDED_KEYS : DISABLE_EXTENDED_KEYS)
      }
    },
    [enableMouseTracking, stdout]
  )

  const suspendTerminal = useCallback(
    async (callback: () => Promise<void>) =>
    {
      if (suspendedRef.current) return
      suspendedRef.current = true
      writeModes(false)
      setFocused(null)
      // a caught SIGTSTP would stop the editor but not Coral, and the shell
      // would never get the terminal back
      const sigtstpHandler =
        process.platform !== 'win32' ? suspendJobRef.current : null
      if (sigtstpHandler) process.removeListener('SIGTSTP', sigtstpHandler)
      try
      {
        // leave raw mode, bracketed paste, kitty state, and rendering to Ink
        await suspendInk(async () =>
        {
          // Ink's read loop re-arms stdin after the key that led here, and an
          // armed stdin takes keys from the child; let it end, then pause
          await nextMacrotask()
          stdin.pause()
          await nextMacrotask()
          await callback()
        })
      }
      finally
      {
        suspendedRef.current = false
        if (mountedRef.current)
        {
          if (sigtstpHandler && suspendJobRef.current === sigtstpHandler)
          {
            process.on('SIGTSTP', sigtstpHandler)
          }
          writeModes(true)
        }
      }
    },
    [stdin, suspendInk, writeModes]
  )

  // * bracketed paste & one paste listener live as long as the App, so Ink never
  // replays a paste as keys to an overlay or approval prompt
  useEffect(() =>
  {
    const dropPaste = () => undefined
    setBracketedPasteMode(true)
    internal_eventEmitter.on('paste', dropPaste)
    return () =>
    {
      internal_eventEmitter.removeListener('paste', dropPaste)
      setBracketedPasteMode(false)
    }
  }, [internal_eventEmitter, setBracketedPasteMode])

  useEffect(() =>
  {
    mountedRef.current = true
    writeModes(true)
    let pending = ''
    let pendingAt = 0

    const suspendJob = () =>
    {
      if (process.platform === 'win32' || suspendedRef.current) return
      void suspendTerminal(
        () =>
          new Promise<void>((resolve, reject) =>
          {
            // stdin is paused & signal handlers don't hold the event loop open,
            // so w/o a timer Node exits before it sees SIGCONT
            const keepAlive = setInterval(() => undefined, KEEP_ALIVE_MS)
            const resume = () =>
            {
              clearInterval(keepAlive)
              resolve()
            }
            process.once('SIGCONT', resume)
            try
            {
              process.kill(process.pid, 'SIGTSTP')
            }
            catch (error)
            {
              clearInterval(keepAlive)
              process.removeListener('SIGCONT', resume)
              reject(error)
            }
          })
      ).catch(() => undefined)
    }
    suspendJobRef.current = suspendJob

    const handleData = (data: string | Buffer) =>
    {
      const raw = typeof data === 'string' ? data : data.toString()
      const parsed = tokenizeTerminalChunk(
        joinHeldTail(pending, raw, pendingAt)
      )
      pending = parsed.pending
      pendingAt = Date.now()
      for (const token of parsed.tokens)
      {
        const event = toInputEvent(token)
        if (event?.key.ctrl && !event.key.meta && event.input === 'z')
          suspendJob()
      }
    }
    // focus reports arrive from the stdin tap, not Ink's input event
    const handlePacket = (packet: string) =>
    {
      if (packet === '\x1b[I' || packet === '\x1b[O')
      {
        setFocused(packet === '\x1b[I')
      }
    }
    internal_eventEmitter.on('input', handleData)
    terminalControlEvents.on('packet', handlePacket)
    if (process.platform !== 'win32') process.on('SIGTSTP', suspendJob)

    return () =>
    {
      mountedRef.current = false
      suspendJobRef.current = null
      internal_eventEmitter.removeListener('input', handleData)
      terminalControlEvents.removeListener('packet', handlePacket)
      process.removeListener('SIGTSTP', suspendJob)
      writeModes(false)
    }
  }, [internal_eventEmitter, suspendTerminal, writeModes])

  return { focused, suspendTerminal }
}
