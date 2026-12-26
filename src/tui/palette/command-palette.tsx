// src/tui/palette/command-palette.tsx
// interactive command palette for slash commands and keybindings

import { InputCursor, type CursorPosition } from '../prompt/prompt-input.js'
import { useMemo, useRef } from 'react'
import {
  paletteFilterCursor,
  buildPaletteLines,
  filterPaletteEntries,
  reducePaletteInput,
  type PaletteEntry,
} from './palette.js'
import { effectiveChordFor, isActionMatch } from '../input/keybindings.js'
import { useCoralInput } from '../input/use-coral-input.js'
import { useLiveState } from '../input/use-live-state.js'
import { appendDraftInput } from '../prompt/grapheme.js'
import type { CoralKey } from '../input/terminal-input.js'
import { LineList } from '../components/line-list.js'

export interface CommandPaletteProps
{
  origin?: CursorPosition
  entries: PaletteEntry[]
  width: number
  height: number
  active?: boolean
  chordOverrides?: ReadonlyMap<string, string>
  onSelect: (entry: PaletteEntry) => void
  onClose: () => void
}

function isCtrlLetter(input: string, key: CoralKey, letter: string): boolean
{
  return key.ctrl && input.toLowerCase() === letter
}

export default function CommandPalette({
  entries,
  width,
  height,
  origin,
  active = true,
  chordOverrides,
  onSelect,
  onClose,
}: CommandPaletteProps)
{
  const [filter, filterRef, setFilter] = useLiveState({
    query: '',
    selectedIndex: 0,
  })
  const { query, selectedIndex } = filter
  // the parent unmounts this after the read, so its later keys go nowhere
  const closedRef = useRef(false)
  const matches = useMemo(
    () => filterPaletteEntries(entries, query),
    [entries, query]
  )
  const safeIndex = Math.min(selectedIndex, Math.max(matches.length - 1, 0))
  const closeChord = useMemo(
    () => effectiveChordFor('open-palette', chordOverrides) ?? null,
    [chordOverrides]
  )
  const lines = useMemo(
    () =>
      buildPaletteLines({
        entries: matches,
        query,
        selectedIndex: safeIndex,
        width,
        height,
        closeChord,
      }),
    [closeChord, height, matches, query, safeIndex, width]
  )

  useCoralInput(
    (input, key) =>
    {
      if (closedRef.current) return
      if (
        key.escape ||
        isCtrlLetter(input, key, 'c') ||
        isActionMatch('open-palette', input, key, chordOverrides)
      )
      {
        closedRef.current = true
        onClose()
        return
      }
      // keys earlier in the same stdin read may have changed the filter
      const live = filterRef.current
      const liveMatches =
        live === filter ? matches : filterPaletteEntries(entries, live.query)
      const liveIndex = Math.min(
        live.selectedIndex,
        Math.max(liveMatches.length - 1, 0)
      )
      if (key.return)
      {
        const selected = liveMatches[liveIndex]
        if (selected?.command || selected?.action)
        {
          closedRef.current = true
          onSelect(selected)
        }
        return
      }

      const next = reducePaletteInput(
        { query: live.query, selectedIndex: liveIndex },
        input,
        key,
        liveMatches.length
      )
      if (next.handled) setFilter(next.state)
    },
    {
      isActive: active,
      onPaste: (text) =>
      {
        if (closedRef.current) return
        setFilter((live) =>
        {
          const query = appendDraftInput(live.query, text)
          return query === live.query ? live : { query, selectedIndex: 0 }
        })
      },
    }
  )

  const cursor = paletteFilterCursor(query, width, height)
  return (
    <>
      {origin && active && cursor && (
        <InputCursor x={origin.x + cursor.x} y={origin.y + cursor.y} />
      )}
      <LineList lines={lines} />
    </>
  )
}
