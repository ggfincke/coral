// src/tui/input/use-coral-input.ts
// connect normalized terminal input to Ink's shared event stream

import type { EventEmitter } from 'node:events'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useStdin } from 'ink'
import { terminalControlEvents } from './control-tap.js'
import {
  createTerminalReplyFilter,
  joinHeldTail,
  tokenizeTerminalChunk,
  toInputEvent,
  type CoralKey,
} from './terminal-input.js'

interface UseCoralInputOptions
{
  isActive?: boolean
  // bracketed-paste text for a consumer w/ a text field; without it, dropped
  onPaste?: (text: string) => void
}

interface CoralStdinContext
{
  setRawMode: (value: boolean) => void
  internal_exitOnCtrlC: boolean
  internal_eventEmitter: EventEmitter
}

export function useCoralInput(
  handler: (input: string, key: CoralKey) => void,
  options: UseCoralInputOptions = {}
): void
{
  const { setRawMode, internal_exitOnCtrlC, internal_eventEmitter } =
    useStdin() as unknown as CoralStdinContext
  const { isActive = true, onPaste } = options
  const pendingRef = useRef('')
  const pendingAtRef = useRef(0)
  const handlerRef = useRef(handler)
  const pasteRef = useRef(onPaste)

  // refresh during commit: a passive effect runs a stdin read later, so the
  // next key would still reach the previous render's handler
  useLayoutEffect(() =>
  {
    handlerRef.current = handler
    pasteRef.current = onPaste
  }, [handler, onPaste])

  useEffect(() =>
  {
    if (!isActive) return

    setRawMode(true)

    return () =>
    {
      setRawMode(false)
    }
  }, [isActive, setRawMode])

  useEffect(() =>
  {
    if (!isActive) return

    const deliverRaw = (raw: string) =>
    {
      const { tokens, pending } = tokenizeTerminalChunk(
        joinHeldTail(pendingRef.current, raw, pendingAtRef.current)
      )
      pendingRef.current = pending
      pendingAtRef.current = Date.now()

      for (const token of tokens)
      {
        const event = toInputEvent(token)
        if (!event) continue
        if (event.input === 'c' && event.key.ctrl && internal_exitOnCtrlC)
        {
          continue
        }

        handlerRef.current(event.input, event.key)
      }
    }

    const replyFilter = createTerminalReplyFilter(deliverRaw)

    const handleData = (data: string | Buffer) =>
    {
      const raw = typeof data === 'string' ? data : data.toString()
      for (const chunk of replyFilter.push(raw))
      {
        deliverRaw(chunk)
      }
    }

    // wheel packets arrive whole from the stdin tap, not Ink's input event
    const handlePacket = (packet: string) =>
    {
      const event = toInputEvent(packet)
      if (event) handlerRef.current(event.input, event.key)
    }

    const handlePaste = (text: string) =>
    {
      pasteRef.current?.(text)
    }

    internal_eventEmitter.on('input', handleData)
    internal_eventEmitter.on('paste', handlePaste)
    terminalControlEvents.on('packet', handlePacket)

    return () =>
    {
      replyFilter.reset()
      pendingRef.current = ''
      internal_eventEmitter.removeListener('input', handleData)
      internal_eventEmitter.removeListener('paste', handlePaste)
      terminalControlEvents.removeListener('packet', handlePacket)
    }
  }, [internal_eventEmitter, internal_exitOnCtrlC, isActive])
}
