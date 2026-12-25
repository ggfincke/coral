// src/tui/prompt/prompt-input.tsx
// inline prompt input with unified keyboard, wheel, and safe text insertion

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { usePaste } from 'ink'
import { LineList } from '../components/line-list.js'
import { style } from '../theme.js'
import { useCoralInput } from '../input/use-coral-input.js'
import { useLiveState } from '../input/use-live-state.js'
import { buildKey, type CoralKey } from '../input/terminal-input.js'
import {
  matchPromptKeybinding,
  resolveOverrideAction,
} from '../input/keybindings.js'
import {
  applyPromptEdit,
  continueWithNewline,
  insertTextAt,
} from './prompt-edit.js'
import {
  EMPTY_EDITOR_MEMORY,
  nextKillIndex,
  popUndo,
  pushKill,
  pushUndo,
  type EditOpKind,
  type EditorMemory,
} from './editor-history.js'
import {
  cycleHistorySearchMatch,
  historySearchPreview,
  IDLE_HISTORY_SEARCH,
  startHistorySearch,
  updateHistorySearchQuery,
  type HistorySearchState,
} from './history-search.js'
import {
  appendDraftInput,
  deleteDraftGrapheme,
  graphemeOffsets,
} from './grapheme.js'
import type { HistoryEntry } from './input-history.js'
import {
  applyVimInput,
  createVimEngine,
  materializeVimRegister,
  pasteInVim,
  vimRegister,
  vimView,
  syncVimDraft,
  type VimEngine,
} from './vim.js'
import {
  boundPastedText,
  buildPastePlaceholder,
  expandPastePlaceholders,
  MAX_STORED_PASTES,
  referencedPasteIds,
  sanitizePastedText,
  shouldPlaceholderize,
} from './paste.js'
import {
  applyCompletion,
  detectCompletion,
  rankCommands,
  rankFiles,
  type CommandSummary,
  type CompletionItem,
} from './completion.js'
import {
  buildCompletionMenuRows,
  renderCompletionRow,
} from './completion-menu.js'
import {
  buildPromptRenderModel,
  movePromptVertically,
  fitPromptLine,
  MAX_PROMPT_VIEW_ROWS,
} from './prompt-render.js'

export type PromptSubmitKind = 'standard' | 'vim'

export interface PromptReset
{
  epoch: number
  kind: PromptSubmitKind | 'external'
}

export interface PromptInputProps
{
  value: string
  placeholder?: string
  focus?: boolean
  showCursor?: boolean
  width?: number
  maxHeight?: number
  allocatedHeight?: number
  onHeightChange?: (rows: number) => void
  // paint one composer row edge to edge, blank allocated rows included
  frameRow?: (row: string, index: number) => string
  filesCacheKey?: string
  completionCommands?: CommandSummary[]
  refreshFiles?: () => Promise<string[]>
  onChange: (value: string) => void
  onSubmit: (value: string, kind: PromptSubmitKind) => void
  reset?: PromptReset
  onEscape: () => void
  onInterrupt: () => void
  onPageUp: () => void
  onPageDown: () => void
  onJumpTop: () => void
  onJumpBottom: () => void
  onHalfPageUp: () => void
  onHalfPageDown: () => void
  onToggleToolOutput: () => void
  onScrollUp: () => void
  onScrollDown: () => void
  onToggleThinking: () => void
  onTogglePermissions: () => void
  onOpenPalette: () => void
  onOpenTranscript?: () => void
  onHistoryUp: () => void
  onHistoryDown: () => void
  // pull the newest queued message into an empty composer; false = no queue
  onQueueEdit?: () => boolean
  // newest-500 history entries for ctrl+r reverse search; absent = disabled
  getHistoryEntries?: () => readonly HistoryEntry[]
  // hand the draft to $EDITOR; resolves after Ink suspends & resumes
  onOpenEditor?: (draft: string) => Promise<string | null>
  // the editor result arrived after the draft was reset and was dropped
  onEditorDiscarded?: () => void
  // route composer keys through the vi engine (NORMAL/INSERT)
  viMode?: boolean
  // canonical chord -> action overrides resolved from prefs at startup
  chordOverrides?: ReadonlyMap<string, string>
}

interface CursorState
{
  value: string
  cursorOffset: number
  cursorWidth: number
}

// the draft & cursor as of the last handled key, ahead of the render
interface LiveDraft
{
  value: string
  cursorOffset: number
}

// a key or paste that arrived after a submit, waiting for the parent's
// answer to render
type HeldKey = { input: string; key: CoralKey } | { paste: string }

const EMPTY_HISTORY_ENTRIES: readonly HistoryEntry[] = []
// eslint-disable-next-line no-control-regex
const TYPED_CONTROL_RE = /[\x00-\x1f\x7f]/
const INITIAL_RESET: PromptReset = { epoch: 0, kind: 'external' }

export default function PromptInput({
  value,
  placeholder = '',
  focus = true,
  showCursor = true,
  width = 80,
  maxHeight = 17,
  allocatedHeight = maxHeight,
  onHeightChange,
  frameRow = (row) => row,
  filesCacheKey,
  completionCommands = [],
  refreshFiles,
  onChange,
  onSubmit,
  reset = INITIAL_RESET,
  onEscape,
  onInterrupt,
  onPageUp,
  onPageDown,
  onJumpTop,
  onJumpBottom,
  onHalfPageUp,
  onHalfPageDown,
  onToggleToolOutput,
  onScrollUp,
  onScrollDown,
  onToggleThinking,
  onTogglePermissions,
  onOpenPalette,
  onOpenTranscript,
  onHistoryUp,
  onHistoryDown,
  onQueueEdit,
  getHistoryEntries,
  onOpenEditor,
  onEditorDiscarded,
  viMode = false,
  chordOverrides,
}: PromptInputProps)
{
  const [cursor, setCursor] = useState<CursorState>({
    value,
    cursorOffset: value.length,
    cursorWidth: 0,
  })
  // * key handlers edit draftRef, never the render closure: Ink delivers every
  // key of one stdin read before React renders, so `value` can be stale
  const draftRef = useRef<LiveDraft>({ value, cursorOffset: value.length })
  const [selectedIndex, selectedIndexRef, setSelectedIndex] = useLiveState(0)
  const [dismissed, dismissedRef, setDismissed] = useLiveState(false)
  const [files, setFiles] = useState<string[]>([])
  const filesCacheKeyRef = useRef(filesCacheKey)
  const fileRequestIdRef = useRef(0)
  const mountedRef = useRef(true)
  // paste tokens map to their stored full text for send-time expansion; ids
  // stay monotonic so a hand-typed lookalike can never resolve to a token
  const pasteRegistryRef = useRef(new Map<number, string>())
  const nextPasteIdRef = useRef(1)
  const [pendingPasteConfirm, pasteConfirmRef, setPendingPasteConfirm] =
    useLiveState(false)
  const [droppedChars, setDroppedChars] = useState(0)
  const [pasteRejected, setPasteRejected] = useState(false)
  const resetEpochRef = useRef(reset.epoch)
  // editor memory: undo coalescing, kill ring, yank-pop span, column intent
  const memoryRef = useRef<EditorMemory>(EMPTY_EDITOR_MEMORY)
  const killRingRef = useRef<readonly string[]>([])
  const killIndexRef = useRef(0)
  const lastYankRef = useRef<{ start: number; end: number } | null>(null)
  const preferredColRef = useRef<number | null>(null)
  useEffect(() =>
  {
    preferredColRef.current = null
  }, [width, value])
  // ctrl+r reverse search: state here, pre-search composer snapshot in a ref
  const [search, searchRef, setSearch] =
    useLiveState<HistorySearchState>(IDLE_HISTORY_SEARCH)
  const searchSavedRef = useRef<{ value: string; cursorOffset: number }>({
    value: '',
    cursorOffset: 0,
  })
  const [viStatusHint, setViStatusHint] = useState<string | null>(null)
  // stale hints are harmless: the render only shows them while viMode is on,
  // and the first NORMAL/INSERT keypress refreshes the value
  const editorBusyRef = useRef(false)
  // vi engine drives the composer while viMode is on; external value changes
  // (paste, history, editor handoff) recreate it preserving the current mode
  const vimEngineRef = useRef<VimEngine | null>(null)
  const [vimMode, setVimMode] = useState<'insert' | 'normal'>('normal')
  useEffect(() =>
  {
    if (viMode)
    {
      vimEngineRef.current = createVimEngine(value)
      if (vimMode === 'insert')
      {
        applyVimInput(vimEngineRef.current, { input: 'i' })
      }
    }
    else
    {
      vimEngineRef.current = null
    }
    // recreate ONLY on mode flips; value sync happens in the drive branch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viMode])

  // only the application can retire a draft; declined submits keep its undo
  // and payloads, while cross-prompt yanks become independent of the registry
  useLayoutEffect(() =>
  {
    if (resetEpochRef.current === reset.epoch) return
    resetEpochRef.current = reset.epoch
    const expandText = (text: string) =>
      expandPastePlaceholders(text, (id) => pasteRegistryRef.current.get(id))
    killRingRef.current =
      reset.kind === 'standard' ? [] : killRingRef.current.map(expandText)
    if (vimEngineRef.current)
    {
      if (reset.kind === 'vim')
      {
        vimEngineRef.current = createVimEngine(value)
        // retire imperative editor state before another input frame arrives
        setVimMode('normal')
      }
      else
      {
        materializeVimRegister(vimEngineRef.current, expandText)
        syncVimDraft(vimEngineRef.current, value, value.length)
      }
      setViStatusHint(vimView(vimEngineRef.current).statusHint)
    }
    pasteRegistryRef.current.clear()
    memoryRef.current = EMPTY_EDITOR_MEMORY
    killIndexRef.current = 0
    lastYankRef.current = null
    preferredColRef.current = null
    searchSavedRef.current = { value: '', cursorOffset: 0 }
    setSearch(IDLE_HISTORY_SEARCH)
    draftRef.current = { value, cursorOffset: value.length }
    setCursor({ value, cursorOffset: value.length, cursorWidth: 0 })
    setPendingPasteConfirm(false)
    setDroppedChars(0)
    setPasteRejected(false)
    setDismissed(false)
    setSelectedIndex(0)
  }, [
    reset.epoch,
    reset.kind,
    value,
    setDismissed,
    setPendingPasteConfirm,
    setSearch,
    setSelectedIndex,
  ])
  // * the live draft follows every value the parent commits, or keys would edit
  // & send text that is not on screen; own edits already match here
  const hasExternalValue = value !== cursor.value
  useLayoutEffect(() =>
  {
    const replaced = draftRef.current
    if (value === replaced.value) return
    if (replaced.value)
    {
      memoryRef.current = pushUndo(memoryRef.current, replaced, 'other')
    }
    draftRef.current = { value, cursorOffset: value.length }
    // only a return to the value `cursor` still holds needs a move; any other
    // recall keeps the completion menu shut so arrows go on through history
    setCursor((current) =>
      current.value === value
        ? { value, cursorOffset: value.length, cursorWidth: 0 }
        : current
    )
    lastYankRef.current = null
  }, [cursor, value])
  const resolvedCursor = useMemo(
    () => ({
      value,
      cursorOffset: Math.min(
        Math.max(hasExternalValue ? value.length : cursor.cursorOffset, 0),
        value.length
      ),
      cursorWidth: 0,
    }),
    [cursor.cursorOffset, hasExternalValue, value]
  )

  // active completion span and ranked suggestions under the cursor
  const query = useMemo(
    () => detectCompletion(value, resolvedCursor.cursorOffset),
    [value, resolvedCursor.cursorOffset]
  )
  const items: CompletionItem[] = useMemo(() =>
  {
    if (!query) return []
    if (query.kind === 'command')
      return rankCommands(query.token, completionCommands)
    return rankFiles(query.token, files)
  }, [query, completionCommands, files])
  const menuRequested =
    focus &&
    showCursor &&
    !dismissed &&
    !hasExternalValue &&
    !search.active &&
    !pasteRejected &&
    (!viMode || vimMode === 'insert') &&
    query !== null &&
    items.length > 0
  const safeIndex = Math.min(selectedIndex, items.length - 1)

  // reset cwd-bound completion state before starting a new-cwd refresh
  const needFiles = query?.kind === 'file'
  useEffect(() =>
  {
    if (filesCacheKeyRef.current === filesCacheKey) return
    filesCacheKeyRef.current = filesCacheKey
    fileRequestIdRef.current += 1

    setFiles([])
    setSelectedIndex(0)
    setDismissed(false)
  }, [filesCacheKey, setDismissed, setSelectedIndex])

  useEffect(() =>
  {
    mountedRef.current = true
    return () =>
    {
      mountedRef.current = false
    }
  }, [])

  // refresh whenever a fresh @-mention query opens
  useEffect(() =>
  {
    if (!needFiles || !refreshFiles)
    {
      fileRequestIdRef.current += 1
      return
    }

    const requestId = ++fileRequestIdRef.current
    const requestCacheKey = filesCacheKey
    void refreshFiles()
      .then((loaded) =>
      {
        if (
          mountedRef.current &&
          fileRequestIdRef.current === requestId &&
          filesCacheKeyRef.current === requestCacheKey
        )
        {
          setFiles(loaded)
        }
      })
      .catch(() => undefined)

    return () =>
    {
      if (fileRequestIdRef.current === requestId) fileRequestIdRef.current += 1
    }
  }, [filesCacheKey, needFiles, refreshFiles])

  // every draft or cursor change lands here first, so the next key of the same
  // stdin read sees it; returns whether the text changed
  const applyDraft = useCallback(
    (nextValue: string, cursorOffset: number, cursorWidth = 0): boolean =>
    {
      const changed = nextValue !== draftRef.current.value
      draftRef.current = { value: nextValue, cursorOffset }
      // yank-pop only follows a yank; yank callers set the span after this
      lastYankRef.current = null
      setCursor({ value: nextValue, cursorOffset, cursorWidth })
      if (changed) onChange(nextValue)
      return changed
    },
    [onChange]
  )

  // keys after a submit in the same stdin read wait for the commit that
  // carries the parent's answer (clear, queue, or keep), then replay
  const heldKeysRef = useRef<HeldKey[] | null>(null)
  const [submitCount, setSubmitCount] = useState(0)
  const submitDraft = useCallback(
    (text: string, kind: PromptSubmitKind) =>
    {
      heldKeysRef.current = []
      setSubmitCount((count) => count + 1)
      onSubmit(text, kind)
    },
    [onSubmit]
  )

  // every mutation funnels through here so undo capture, menu state, & the
  // vertical column intent stay consistent
  const commitEdit = useCallback(
    (
      next: {
        value: string
        cursorOffset: number
        cursorWidth: number
        killed?: string
      },
      op: EditOpKind
    ) =>
    {
      // cursor-only moves end a typing run but never cost an undo press
      const before = draftRef.current
      memoryRef.current =
        next.value === before.value
          ? { ...memoryRef.current, lastOpCharInsert: false }
          : pushUndo(memoryRef.current, before, op)
      if (next.killed)
      {
        killRingRef.current = pushKill(killRingRef.current, next.killed)
        killIndexRef.current = 0
      }
      lastYankRef.current = null
      preferredColRef.current = null

      if (applyDraft(next.value, next.cursorOffset, next.cursorWidth))
      {
        if (!next.value)
        {
          setPendingPasteConfirm(false)
          setDroppedChars(0)
        }
        setDismissed(false)
        setSelectedIndex(0)
      }
    },
    [applyDraft, setDismissed, setPendingPasteConfirm, setSelectedIndex]
  )

  // splice the highlighted suggestion into the prompt and close the menu; the
  // caller checked that the rendered menu still matches the live draft
  const acceptCompletion = useCallback(() =>
  {
    if (!query || items.length === 0) return
    const item = items[Math.min(selectedIndexRef.current, items.length - 1)]!
    const next = applyCompletion(draftRef.current.value, query, item)
    commitEdit({ ...next, cursorWidth: 0 }, 'other')
  }, [commitEdit, items, query, selectedIndexRef])

  const undoEdit = useCallback(() =>
  {
    const live = draftRef.current
    const popped = popUndo(memoryRef.current, live)
    memoryRef.current = popped.memory
    const restore = popped.restore
    if (restore.value === live.value) return

    applyDraft(restore.value, restore.cursorOffset)
    setDismissed(false)
    setSelectedIndex(0)
  }, [applyDraft, setDismissed, setSelectedIndex])

  const yankText = useCallback(
    (text: string) =>
    {
      if (!text) return
      const start = draftRef.current.cursorOffset
      commitEdit(insertTextAt(draftRef.current.value, start, text), 'other')
      lastYankRef.current = { start, end: start + text.length }
      killIndexRef.current = 0
    },
    [commitEdit]
  )

  const yankPopCycle = useCallback(() =>
  {
    const span = lastYankRef.current
    const ring = killRingRef.current
    if (!span || ring.length < 2) return

    killIndexRef.current = nextKillIndex(ring.length, killIndexRef.current)
    const replacement = ring[killIndexRef.current] ?? ''
    const live = draftRef.current.value
    const nextValue =
      live.slice(0, span.start) + replacement + live.slice(span.end)
    applyDraft(nextValue, span.start + replacement.length)
    lastYankRef.current = {
      start: span.start,
      end: span.start + replacement.length,
    }
  }, [applyDraft])

  // classify an edit for undo coalescing: plain typing runs collapse into one
  // unit, whether keys arrive one per read or several in one token
  const editOpKind = useCallback((input: string, key: CoralKey): EditOpKind =>
  {
    const plain =
      input.length > 0 &&
      !TYPED_CONTROL_RE.test(input) &&
      !key.ctrl &&
      !key.meta &&
      !key.backspace &&
      !key.delete &&
      !key.tab &&
      !key.return &&
      !key.escape
    return plain ? 'char-insert' : 'other'
  }, [])

  // leave search mode; restore=true puts the pre-search draft back untouched
  const finishSearch = useCallback(
    (restore: boolean) =>
    {
      const saved = searchSavedRef.current
      setSearch(IDLE_HISTORY_SEARCH)
      if (!restore) return

      applyDraft(saved.value, saved.cursorOffset)
    },
    [applyDraft, setSearch]
  )

  const handleSearchInput = useCallback(
    (input: string, key: CoralKey) =>
    {
      const entries = getHistoryEntries?.() ?? []

      if (key.ctrl && input === 'r')
      {
        setSearch((prev) => cycleHistorySearchMatch(entries, prev))
        return
      }
      if (key.escape)
      {
        // esc cancels & restores; it must never abort a run from here
        finishSearch(true)
        return
      }
      if (key.return)
      {
        const preview = historySearchPreview(entries, searchRef.current)
        if (preview !== null)
        {
          commitEdit(
            { value: preview, cursorOffset: preview.length, cursorWidth: 0 },
            'other'
          )
        }
        setSearch(IDLE_HISTORY_SEARCH)
        return
      }
      if (key.backspace || key.delete)
      {
        setSearch((prev) =>
          updateHistorySearchQuery(
            entries,
            prev,
            deleteDraftGrapheme(prev.query)
          )
        )
        return
      }
      if (!input || key.ctrl || key.meta)
      {
        // unhandled control keys close search w/ the draft preserved
        finishSearch(true)
        return
      }

      setSearch((prev) =>
        updateHistorySearchQuery(
          entries,
          prev,
          appendDraftInput(prev.query, input)
        )
      )
    },
    [commitEdit, finishSearch, getHistoryEntries, searchRef, setSearch]
  )

  // splice pasted text at the cursor through the same edit path as typing so
  // cursor clamping & menu state stay in sync
  const insertPastedText = useCallback(
    (text: string) =>
    {
      const live = draftRef.current
      const engine = viMode ? vimEngineRef.current : null
      if (engine && vimView(engine).mode === 'normal')
      {
        syncVimDraft(engine, live.value, live.cursorOffset)
        const { value, cursorOffset } = pasteInVim(engine, text)
        commitEdit({ value, cursorOffset, cursorWidth: 0 }, 'other')
        return
      }
      const nextState = applyPromptEdit({
        value: live.value,
        input: text,
        key: buildKey(),
        cursor: { cursorOffset: live.cursorOffset, cursorWidth: 0 },
      })
      if (!nextState || nextState.value === live.value) return
      commitEdit(nextState, 'other')
    },
    [commitEdit, viMode]
  )

  // bracketed pastes arrive on a channel useInput never sees; DECSET 2004
  // enablement & refcounting belong to the hook itself
  const handlePaste = useCallback(
    (raw: string) =>
    {
      if (heldKeysRef.current)
      {
        heldKeysRef.current.push({ paste: raw })
        return
      }
      const text = sanitizePastedText(raw)
      if (!text) return
      if (searchRef.current.active)
      {
        const entries = getHistoryEntries?.() ?? []
        setSearch((current) =>
          updateHistorySearchQuery(entries, current, current.query + text)
        )
        return
      }

      if (!shouldPlaceholderize(text))
      {
        setPasteRejected(false)
        if (text.includes('\n')) setPendingPasteConfirm(true)
        insertPastedText(text)
        return
      }

      const registry = pasteRegistryRef.current
      if (registry.size >= MAX_STORED_PASTES)
      {
        // release payloads no draft, undo, yank, or vi register can reach
        const referenced = referencedPasteIds([
          draftRef.current.value,
          searchSavedRef.current.value,
          ...memoryRef.current.undoStack.map((snapshot) => snapshot.value),
          ...killRingRef.current,
          ...(vimEngineRef.current ? [vimRegister(vimEngineRef.current)] : []),
        ])
        for (const id of registry.keys())
        {
          if (!referenced.has(id)) registry.delete(id)
        }
      }
      if (registry.size >= MAX_STORED_PASTES)
      {
        setPasteRejected(true)
        return
      }
      setPasteRejected(false)
      const id = nextPasteIdRef.current
      nextPasteIdRef.current += 1
      const bounded = boundPastedText(text)
      setDroppedChars((count) => count + bounded.truncatedChars)

      registry.set(id, bounded.text)

      insertPastedText(buildPastePlaceholder(id, text))
      setPendingPasteConfirm(true)
    },
    [
      getHistoryEntries,
      insertPastedText,
      searchRef,
      setPendingPasteConfirm,
      setSearch,
    ]
  )
  usePaste(handlePaste, { isActive: focus })

  // during search the composer previews the current match without touching
  // the real draft state
  const searchPreviewText = search.active
    ? historySearchPreview(
        getHistoryEntries?.() ?? EMPTY_HISTORY_ENTRIES,
        search
      )
    : null
  const displayValue = searchPreviewText ?? value
  const contentWidth = Math.max(1, Math.floor(width))
  const rowBudget = Math.max(1, Math.floor(maxHeight))
  const searchLabel = searchPreviewText === null ? 'no match' : 'find'
  const searchActions =
    contentWidth >= 70
      ? ' · Enter use · Esc cancel · Ctrl+R older'
      : ' · Enter use · Esc cancel'
  const searchQuery = fitPromptLine(
    search.query,
    Math.max(1, contentWidth - searchLabel.length - searchActions.length - 3)
  )
  const hint = pasteRejected
    ? 'Paste limit reached; send this draft before another large paste'
    : search.active
      ? `${searchLabel} '${searchQuery}'${searchActions}`
      : focus && pendingPasteConfirm
        ? `paste · ${viMode ? ':wq confirms, Enter sends' : 'Enter confirms, next Enter sends'}${droppedChars ? ` · ${droppedChars} chars dropped` : ''}`
        : viMode && viStatusHint
          ? viStatusHint
          : droppedChars
            ? `${droppedChars} pasted characters dropped · Ctrl+G to inspect`
            : null
  const hintRows = hint && rowBudget > 1 ? 1 : 0
  const displayPlaceholder = displayValue.length === 0 && placeholder.length > 0
  const draft = useMemo(
    () =>
      buildPromptRenderModel(
        displayPlaceholder
          ? fitPromptLine(placeholder, contentWidth)
          : displayValue,
        displayPlaceholder
          ? 0
          : searchPreviewText !== null
            ? displayValue.length
            : resolvedCursor.cursorOffset,
        0,
        contentWidth,
        Math.min(MAX_PROMPT_VIEW_ROWS, rowBudget - hintRows),
        showCursor && focus
      ),
    [
      contentWidth,
      displayPlaceholder,
      displayValue,
      focus,
      hintRows,
      placeholder,
      resolvedCursor.cursorOffset,
      rowBudget,
      searchPreviewText,
      showCursor,
    ]
  )
  const desiredCompletionRows = useMemo(
    () =>
      menuRequested && query
        ? buildCompletionMenuRows(
            items,
            safeIndex,
            query.kind,
            contentWidth,
            rowBudget - draft.rows.length - hintRows
          )
        : [],
    [
      contentWidth,
      draft.rows.length,
      hintRows,
      items,
      menuRequested,
      query,
      rowBudget,
      safeIndex,
    ]
  )
  const desiredHeight = Math.min(
    rowBudget,
    draft.rows.length + hintRows + desiredCompletionRows.length
  )
  useEffect(() =>
  {
    onHeightChange?.(desiredHeight)
  }, [onHeightChange, desiredHeight])

  // the parent applies desired height on a later frame; keep the cursor visible
  // within its current allocation without segmenting the draft a second time
  const allocatedRows = Math.max(
    1,
    Math.min(rowBudget, Math.floor(allocatedHeight))
  )
  const visibleHintRows = hint && allocatedRows > 1 ? 1 : 0
  const visibleDraftRows = Math.min(
    draft.rows.length,
    allocatedRows - visibleHintRows
  )
  const draftStart = Math.max(
    0,
    Math.min(
      draft.cursorRow - Math.floor(visibleDraftRows / 2),
      draft.rows.length - visibleDraftRows
    )
  )
  const displayedDraft = draft.rows.slice(
    draftStart,
    draftStart + visibleDraftRows
  )
  const completionRows =
    allocatedRows >= desiredHeight
      ? desiredCompletionRows
      : menuRequested && query
        ? buildCompletionMenuRows(
            items,
            safeIndex,
            query.kind,
            contentWidth,
            allocatedRows - displayedDraft.length - visibleHintRows
          )
        : []
  // a hidden suggestion must never consume Enter or navigation keys
  const menuOpen = completionRows.some((row) => !row.detail)

  const handleInput = useCallback(
    function handleKey(input: string, key: CoralKey): void
    {
      if (heldKeysRef.current)
      {
        heldKeysRef.current.push({ input, key })
        return
      }
      setPasteRejected(false)
      const live = draftRef.current
      // the menu on screen was built for the rendered draft; once an earlier
      // key of this stdin read changed the draft it no longer applies
      const menuLive =
        menuOpen &&
        !dismissedRef.current &&
        live.value === value &&
        live.cursorOffset === resolvedCursor.cursorOffset
      const menuIndex = Math.min(selectedIndexRef.current, items.length - 1)
      const searching = searchRef.current.active

      if (key.ctrl && input === 'c')
      {
        if (searching) finishSearch(true)
        onInterrupt()
        return
      }
      // the App-lifetime terminal owner handles job-control input
      if (key.ctrl && input === 'z') return

      if (key.wheelUp)
      {
        onScrollUp()
        return
      }
      if (key.wheelDown)
      {
        onScrollDown()
        return
      }

      // transcript navigation wins over composer arrows so meta-modified
      // scrolls & ctrl+jumps reach App even inside a multi-line draft;
      // session chord overrides are consulted before the built-in defaults
      const binding =
        resolveOverrideAction(input, key, chordOverrides) ??
        matchPromptKeybinding(input, key)
      if (binding === 'jump-top')
      {
        onJumpTop()
        return
      }
      if (binding === 'jump-bottom')
      {
        onJumpBottom()
        return
      }
      if (binding === 'half-page-up')
      {
        onHalfPageUp()
        return
      }
      if (binding === 'half-page-down')
      {
        onHalfPageDown()
        return
      }
      if (binding === 'toggle-tool-output')
      {
        onToggleToolOutput()
        return
      }
      if (binding === 'page-up')
      {
        onPageUp()
        return
      }
      if (binding === 'page-down')
      {
        onPageDown()
        return
      }
      if (binding === 'toggle-thinking')
      {
        onToggleThinking()
        return
      }
      if (binding === 'toggle-permissions')
      {
        onTogglePermissions()
        return
      }
      if (binding === 'open-palette')
      {
        onOpenPalette()
        return
      }
      if (binding === 'open-transcript')
      {
        onOpenTranscript?.()
        return
      }
      if (binding === 'open-editor' && onOpenEditor)
      {
        if (!editorBusyRef.current)
        {
          // a search left open would put its saved draft over the edit
          if (searching) finishSearch(true)
          editorBusyRef.current = true
          const editorEpoch = resetEpochRef.current
          void onOpenEditor(
            expandPastePlaceholders(draftRef.current.value, (id) =>
              pasteRegistryRef.current.get(id)
            )
          )
            .then((edited) =>
            {
              if (
                edited !== null &&
                mountedRef.current &&
                editorEpoch === resetEpochRef.current
              )
              {
                commitEdit(
                  {
                    value: edited,
                    cursorOffset: edited.length,
                    cursorWidth: 0,
                  },
                  'other'
                )
                if (edited.includes('\n') || shouldPlaceholderize(edited))
                  setPendingPasteConfirm(true)
              }
              else if (edited !== null && mountedRef.current)
              {
                onEditorDiscarded?.()
              }
            })
            .finally(() =>
            {
              editorBusyRef.current = false
            })
        }
        return
      }

      // ctrl+r opens reverse search over history; an active search owns every
      // key except ctrl+c, which cancels first then still interrupts
      if (!searching && getHistoryEntries && key.ctrl && input === 'r')
      {
        searchSavedRef.current = live
        setSearch(startHistorySearch())
        return
      }
      if (searching)
      {
        handleSearchInput(input, key)
        return
      }

      // the engine's mode is live; the vimMode state only drives rendering
      const engine = viMode ? vimEngineRef.current : null
      const before = engine ? vimView(engine) : null
      // application shortcuts keep priority in vi mode; only editor input
      // reaches the engine, so ctrl/meta keys cannot become literal letters
      if (
        engine &&
        before &&
        (before.mode === 'normal' || (key.escape && !menuLive))
      )
      {
        // NORMAL edits share the composer's undo history; the restored cursor
        // is clamped back onto a character
        const undoInNormal = () =>
        {
          undoEdit()
          const restored = draftRef.current
          syncVimDraft(engine, restored.value, restored.cursorOffset)
          applyDraft(restored.value, vimView(engine).cursorOffset)
        }
        if (key.ctrl && input === '_')
        {
          undoInNormal()
          return
        }
        if (
          (key.ctrl || key.meta) &&
          !(key.ctrl && input === 'j') &&
          !key.return
        )
          return

        // a coalesced NORMAL run is a command sequence (`dw`, `ihello`);
        // replay it one grapheme at a time so `i` hands the rest to INSERT
        const offsets = before.mode === 'normal' ? graphemeOffsets(input) : []
        if (offsets.length > 2)
        {
          for (let index = 0; index + 1 < offsets.length; index++)
          {
            handleKey(input.slice(offsets[index], offsets[index + 1]), key)
          }
          return
        }

        if (
          before.value !== live.value ||
          before.cursorOffset !== live.cursorOffset
        )
        {
          syncVimDraft(engine, live.value, live.cursorOffset)
        }

        const next = applyVimInput(engine, {
          input: key.return ? '' : key.ctrl && input === 'j' ? '\n' : input,
          escape: key.escape,
          return: key.return,
          backspace: key.backspace,
          delete: key.delete,
        })
        setVimMode(next.mode)
        setViStatusHint(next.statusHint)

        if (next.submitRequested)
        {
          if (pasteConfirmRef.current)
          {
            setPendingPasteConfirm(false)
            return
          }
          submitDraft(
            expandPastePlaceholders(next.value, (id) =>
              pasteRegistryRef.current.get(id)
            ),
            'vim'
          )
          return
        }

        if (next.undoRequested)
        {
          undoInNormal()
          return
        }
        commitEdit(
          {
            value: next.value,
            cursorOffset: Math.min(next.cursorOffset, next.value.length),
            cursorWidth: 0,
          },
          'other'
        )
        // a change that enters INSERT (`cw`, `o`) and the text typed after it
        // undo as one step, so the typing run joins the change's snapshot
        if (next.mode === 'insert' && next.value !== live.value)
        {
          memoryRef.current = { ...memoryRef.current, lastOpCharInsert: true }
        }
        return
      }

      if (key.return && (key.meta || key.shift))
      {
        commitEdit(insertTextAt(live.value, live.cursorOffset, '\n'), 'other')
        return
      }

      // the completion menu owns arrows/tab/enter/escape while it's open
      if (menuLive)
      {
        if (key.upArrow)
        {
          setSelectedIndex((i) => Math.max(0, i - 1))
          return
        }
        if (key.downArrow)
        {
          setSelectedIndex((i) => Math.min(items.length - 1, i + 1))
          return
        }
        if (key.tab)
        {
          acceptCompletion()
          return
        }
        // enter on a suggestion that only pads the already-typed token has
        // nothing to insert, so it sends instead of eating the keypress
        if (key.return)
        {
          const item = items[menuIndex]!
          const applied = applyCompletion(live.value, query!, item)
          if (applied.value.trim() !== live.value.trim())
          {
            acceptCompletion()
            return
          }
        }
        if (key.escape)
        {
          setDismissed(true)
          setSelectedIndex(0)
          return
        }
      }

      if (engine && key.return)
      {
        commitEdit(insertTextAt(live.value, live.cursorOffset, '\n'), 'other')
        return
      }

      if (key.upArrow || key.downArrow)
      {
        // vertical movement owns the arrows inside a multi-line draft; history
        // recall takes over at the first/last-line boundaries
        const deltaRows = key.upArrow ? -1 : 1
        const moved = movePromptVertically(
          live.value,
          live.cursorOffset,
          deltaRows,
          contentWidth,
          preferredColRef.current
        )
        if (moved)
        {
          preferredColRef.current = moved.preferredCol
          applyDraft(live.value, moved.offset)
          return
        }

        if (key.upArrow)
        {
          onHistoryUp()
        }
        else
        {
          onHistoryDown()
        }
        return
      }

      if (key.escape)
      {
        onEscape()
        return
      }
      if (key.ctrl && input === '_')
      {
        undoEdit()
        return
      }
      if (key.ctrl && input === 'v')
      {
        yankText(killRingRef.current[0] ?? '')
        return
      }
      if (key.meta && input === 'y')
      {
        yankPopCycle()
        return
      }
      // meta+backspace edits the queue when one exists; otherwise it stays a
      // normal backward word-kill
      if (key.meta && key.backspace && onQueueEdit && live.value.length === 0)
      {
        if (onQueueEdit()) return
      }
      if (key.tab)
      {
        return
      }
      if (key.return)
      {
        // first Enter after a multi-line paste confirms it instead of sending
        // the whole block straight to the model
        if (pasteConfirmRef.current)
        {
          setPendingPasteConfirm(false)
          return
        }

        // trailing '\' continues onto a new line instead of submitting
        const continued = continueWithNewline(live.value, live.cursorOffset)
        if (continued)
        {
          commitEdit(continued, 'other')
          return
        }

        submitDraft(
          expandPastePlaceholders(live.value, (id) =>
            pasteRegistryRef.current.get(id)
          ),
          'standard'
        )
        return
      }
      const nextState = applyPromptEdit({
        value: live.value,
        input,
        key,
        cursor: { cursorOffset: live.cursorOffset, cursorWidth: 0 },
      })
      if (!nextState) return

      commitEdit(nextState, editOpKind(input, key))
    },
    [
      acceptCompletion,
      applyDraft,
      chordOverrides,
      commitEdit,
      contentWidth,
      dismissedRef,
      editOpKind,
      finishSearch,
      getHistoryEntries,
      handleSearchInput,
      items,
      menuOpen,
      onEditorDiscarded,
      onEscape,
      onHalfPageDown,
      onHalfPageUp,
      onHistoryDown,
      onHistoryUp,
      onInterrupt,
      onJumpBottom,
      onJumpTop,
      onOpenEditor,
      onOpenPalette,
      onOpenTranscript,
      onPageDown,
      onPageUp,
      onQueueEdit,
      onScrollDown,
      onScrollUp,
      onTogglePermissions,
      onToggleThinking,
      onToggleToolOutput,
      pasteConfirmRef,
      query,
      resolvedCursor.cursorOffset,
      searchRef,
      selectedIndexRef,
      setDismissed,
      setPendingPasteConfirm,
      setSearch,
      setSelectedIndex,
      submitDraft,
      undoEdit,
      value,
      viMode,
      yankPopCycle,
      yankText,
    ]
  )

  // the reset & external-value effects above already resynced draftRef; a
  // submit that moved focus elsewhere drops the rest of its read
  useLayoutEffect(() =>
  {
    const held = heldKeysRef.current
    if (!held) return
    heldKeysRef.current = null
    if (!focus) return
    for (const item of held)
    {
      if ('paste' in item) handlePaste(item.paste)
      else handleInput(item.input, item.key)
    }
  }, [focus, handleInput, handlePaste, submitCount])

  useCoralInput(handleInput, { isActive: focus })

  const rows = [
    ...displayedDraft.map((row) =>
      displayPlaceholder ? style('muted')(row) : row
    ),
    ...(visibleHintRows > 0
      ? [style('muted')(fitPromptLine(hint ?? '', contentWidth))]
      : []),
    ...completionRows.map(renderCompletionRow),
  ]
  while (rows.length < allocatedRows) rows.push('')

  return <LineList lines={rows.map(frameRow)} />
}
