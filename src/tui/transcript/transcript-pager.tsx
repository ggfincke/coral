// src/tui/transcript/transcript-pager.tsx
// full-height transcript overlay with less-style paging and substring search

import { useEffect, useMemo, useRef } from 'react'
import { InputCursor } from '../prompt/prompt-input.js'
import { visibleWidth } from '../wrap.js'
import { LineList } from '../components/line-list.js'
import { useCoralInput } from '../input/use-coral-input.js'
import { useLiveState } from '../input/use-live-state.js'
import { appendDraftInput } from '../prompt/grapheme.js'
import {
  searchPrefix,
  buildPagerFooter,
  buildPagerTitle,
  findMatchRows,
  highlightRow,
  initialPagerState,
  maxPagerTop,
  plainRow,
  plainRowsFor,
  reducePagerInput,
  type PagerState,
} from './pager.js'
import {
  blankCutEdge,
  buildCommittedTranscript,
  buildLiveTranscript,
  type TranscriptOptions,
} from './transcript.js'

export interface TranscriptPagerProps
{
  transcript: Omit<TranscriptOptions, 'width' | 'forceExpanded'>
  width: number
  height: number
  originX?: number
  active?: boolean
  onClose: () => void
  // ctrl+c inside the pager; the owner decides between stopping a run and closing
  onInterrupt: () => void
}

// title row plus footer row around the body
const CHROME_ROWS = 2

export default function TranscriptPager({
  transcript,
  width,
  height,
  originX,
  active = true,
  onClose,
  onInterrupt,
}: TranscriptPagerProps)
{
  const bodyHeight = Math.max(height - CHROME_ROWS, 1)
  // tool outputs show in full here; the committed rows come from the shared
  // cache keyed by the blocks array, so ticks only re-render the live tail
  const committed = buildCommittedTranscript({
    ...transcript,
    width,
    forceExpanded: true,
  })
  const live = buildLiveTranscript(
    { ...transcript, width, forceExpanded: true },
    committed.blockCount
  )
  const rows = useMemo(
    () => [...committed.lines, ...live.lines],
    [committed.lines, live.lines]
  )
  const plain = useMemo(
    () => [...plainRowsFor(committed.lines), ...live.lines.map(plainRow)],
    [committed.lines, live.lines]
  )

  const [state, stateRef, setState] = useLiveState<PagerState>(() =>
    initialPagerState(rows.length, bodyHeight)
  )

  // follow the bottom while already there (even across resizes); scrolled-up
  // readers keep their top row as the tail grows, or re-anchor by ratio on
  // width changes (which also drop the stale match row)
  const geometryRef = useRef({ total: rows.length, bodyHeight, width })
  useEffect(() =>
  {
    const previous = geometryRef.current
    geometryRef.current = { total: rows.length, bodyHeight, width }
    if (
      previous.total === rows.length &&
      previous.bodyHeight === bodyHeight &&
      previous.width === width
    )
      return
    setState((current) =>
    {
      const limit = maxPagerTop(rows.length, bodyHeight)
      const wasAtBottom =
        current.top >= maxPagerTop(previous.total, previous.bodyHeight)
      if (previous.width !== width)
      {
        const ratio = previous.total > 0 ? current.top / previous.total : 0
        return {
          ...current,
          top: wasAtBottom
            ? limit
            : Math.min(Math.round(ratio * rows.length), limit),
          current: null,
        }
      }
      return {
        ...current,
        top: wasAtBottom ? limit : Math.min(current.top, limit),
      }
    })
  }, [bodyHeight, rows.length, setState, width])

  const matches = useMemo(
    () => findMatchRows(plain, state.query),
    [plain, state.query]
  )
  const matchRows = useMemo(() => new Set(matches), [matches])

  useCoralInput(
    (input, key) =>
    {
      // keys earlier in the same stdin read may have moved the pager
      const live = stateRef.current
      const step = reducePagerInput(live, input, key, {
        total: rows.length,
        bodyHeight,
        matchesFor: (query) => findMatchRows(plain, query),
      })
      if (step.interrupt)
      {
        onInterrupt()
        return
      }
      if (step.close)
      {
        onClose()
        return
      }
      if (step.state !== live) setState(step.state)
    },
    {
      isActive: active,
      // only an open search draft takes pasted text
      onPaste: (text) =>
        setState((live) =>
          live.draft === null
            ? live
            : { ...live, draft: appendDraftInput(live.draft, text) }
        ),
    }
  )

  // the visible slice is a handful of rows, so build it each render and let
  // the compiler decide what to memoize
  const top = Math.min(state.top, maxPagerTop(rows.length, bodyHeight))
  const body: string[] = []
  for (let row = top; row < top + bodyHeight; row++)
  {
    const line = rows[row]
    if (line === undefined)
    {
      body.push('')
      continue
    }
    body.push(
      matchRows.has(row)
        ? highlightRow(line, state.query, row === state.current)
        : row === top && top > 0
          ? blankCutEdge(line)
          : line
    )
  }
  const lines = [
    buildPagerTitle(width),
    ...body,
    buildPagerFooter(state, { total: rows.length, bodyHeight }, matches, width),
  ]

  return (
    <>
      {originX !== undefined && active && state.draft !== null && (
        <InputCursor
          x={originX + visibleWidth(searchPrefix(state.draft, width))}
          y={height - 1}
        />
      )}
      <LineList lines={lines} />
    </>
  )
}
