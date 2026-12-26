// src/tui/input/keybindings.ts
// shared keybinding registry for help, palette, and prompt handlers

import {
  buildChordLookup,
  normalizeChord,
  parseKeybindingOverrides,
  type KeybindingOverride,
} from './keybinding-config.js'

// * every action a prompt chord can trigger: the union and the override set
// both derive from this list
const PROMPT_ACTIONS = [
  'toggle-thinking',
  'toggle-permissions',
  'page-up',
  'page-down',
  'jump-top',
  'jump-bottom',
  'half-page-up',
  'half-page-down',
  'toggle-tool-output',
  'open-transcript',
  'open-palette',
  'open-editor',
] as const

export type PromptKeybinding = (typeof PROMPT_ACTIONS)[number]

// palette-runnable actions; the other two are wired in PromptInput only
export type KeybindingAction = Exclude<
  PromptKeybinding,
  'open-palette' | 'open-editor'
>

export interface KeybindingSummary
{
  keys: string
  description: string
  action?: KeybindingAction
  bindingActions?: readonly PromptKeybinding[]
}

export interface KeybindingDisplayOptions
{
  showDefaults?: boolean
  platform?: NodeJS.Platform
}

// minimal key shape so this module stays free of CoralKey
export interface KeybindingKey
{
  ctrl: boolean
  pageUp: boolean
  pageDown: boolean
  meta?: boolean
  shift?: boolean
  home?: boolean
  end?: boolean
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  return?: boolean
  tab?: boolean
  backspace?: boolean
  delete?: boolean
  escape?: boolean
  functionKey?: string
}

const DEFAULT_ACTION_CHORDS: Record<PromptKeybinding, string> = {
  'open-palette': 'ctrl+p',
  'toggle-permissions': 'ctrl+y',
  'toggle-thinking': 'ctrl+t',
  'toggle-tool-output': 'ctrl+o',
  'open-editor': 'ctrl+g',
  'open-transcript': 'ctrl+l',
  'page-up': 'pageup',
  'page-down': 'pagedown',
  'half-page-up': 'meta+up',
  'half-page-down': 'meta+down',
  'jump-top': 'ctrl+home',
  'jump-bottom': 'ctrl+end',
}

const DEFAULT_CHORD_LABELS: Partial<Record<PromptKeybinding, string>> = {
  'page-up': 'pgup',
  'page-down': 'pgdn',
  'half-page-up': 'meta+↑',
  'half-page-down': 'meta+↓',
}

export function metaKeyLabel(
  platform: NodeJS.Platform = process.platform
): 'option' | 'alt'
{
  return platform === 'darwin' ? 'option' : 'alt'
}

// render canonical 'meta+' chords as option+ on macOS and alt+ elsewhere
export function formatChordForDisplay(
  chord: string,
  platform: NodeJS.Platform = process.platform
): string
{
  return chord.replace(/\bmeta\+/g, `${metaKeyLabel(platform)}+`)
}

// canonical rows advertised in help & the palette; every overridable action
// names its row via bindingActions while matchPromptKeybinding owns defaults
const RAW_KEYBINDINGS: readonly KeybindingSummary[] = [
  {
    keys: 'ctrl+p',
    description: 'Open command palette',
    bindingActions: ['open-palette'],
  },
  {
    keys: 'ctrl+y',
    description: 'Toggle permission mode (ask / yolo)',
    action: 'toggle-permissions',
    bindingActions: ['toggle-permissions'],
  },
  {
    keys: 'ctrl+t',
    description: 'Toggle thinking/reasoning visibility',
    action: 'toggle-thinking',
    bindingActions: ['toggle-thinking'],
  },
  {
    keys: 'ctrl+c',
    description: 'Interrupt generation (or exit when idle)',
  },
  {
    keys: 'esc',
    description:
      'Interrupt generation; press twice when idle to fork an earlier prompt',
  },
  {
    keys: '↑↓',
    description: 'Move cursor / navigate input history',
  },
  {
    keys: 'ctrl+r',
    description: 'Reverse-search input history',
  },
  {
    keys: 'ctrl+j / meta+enter',
    description: 'Insert newline',
  },
  {
    keys: '\\ + enter',
    description: 'Continue draft on a new line',
  },
  {
    keys: 'ctrl+w / ctrl+u / ctrl+k',
    description: 'Kill word / to line start / to line end',
  },
  {
    keys: 'ctrl+v',
    description: 'Yank last kill (meta+y cycles)',
  },
  {
    keys: 'ctrl+_',
    description: 'Undo prompt edit (meta+z redoes)',
  },
  {
    keys: 'ctrl+o',
    description: 'Expand/collapse the targeted visible tool output',
    bindingActions: ['toggle-tool-output'],
  },
  {
    keys: 'ctrl+g',
    description: 'Compose the draft in $EDITOR',
    bindingActions: ['open-editor'],
  },
  {
    keys: 'ctrl+l',
    description: 'Open the full-screen transcript pager (/ searches)',
    action: 'open-transcript',
    bindingActions: ['open-transcript'],
  },
  {
    keys: 'meta+backspace',
    description: 'Pause queue and edit newest entry (empty composer)',
  },
  {
    keys: 'pgup/dn',
    description: 'Page through transcript',
    bindingActions: ['page-up', 'page-down'],
  },
  {
    keys: 'meta+↑↓ / ctrl+home·end',
    description: 'Half-page / jump transcript',
    bindingActions: [
      'half-page-up',
      'half-page-down',
      'jump-top',
      'jump-bottom',
    ],
  },
]

// group conflict-resolved chord -> action entries into effective action -> chords
export function effectiveOverridesByAction(
  lookup?: ReadonlyMap<string, string>
): Map<PromptKeybinding, string[]>
{
  const byAction = new Map<PromptKeybinding, string[]>()
  if (!lookup) return byAction
  for (const [chord, action] of lookup)
  {
    if (!OVERRIDABLE_ACTIONS.has(action)) continue
    const key = action as PromptKeybinding
    const list = byAction.get(key)
    if (list) list.push(chord)
    else byAction.set(key, [chord])
  }
  return byAction
}

// the chords that run an action now, or undefined once another action has taken
// its default
export function effectiveChordFor(
  action: PromptKeybinding,
  lookup?: ReadonlyMap<string, string>,
  platform: NodeJS.Platform = process.platform
): string | undefined
{
  const chords = effectiveOverridesByAction(lookup).get(action)
  if (chords)
    return chords
      .map((chord) => formatChordForDisplay(chord, platform))
      .join(', ')
  const holder = lookup?.get(DEFAULT_ACTION_CHORDS[action])
  if (holder !== undefined && OVERRIDABLE_ACTIONS.has(holder)) return undefined
  return defaultChordLabel(action, platform)
}

function defaultChordLabel(
  action: PromptKeybinding,
  platform: NodeJS.Platform
): string
{
  return formatChordForDisplay(
    DEFAULT_CHORD_LABELS[action] ?? DEFAULT_ACTION_CHORDS[action],
    platform
  )
}

export function chordLookupsEqual(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>
): boolean
{
  if (left.size !== right.size) return false
  for (const [chord, action] of left)
  {
    if (right.get(chord) !== action) return false
  }
  return true
}

function formatBindingRowKeys(
  binding: KeybindingSummary,
  lookup: ReadonlyMap<string, string> | undefined,
  showDefaults: boolean,
  platform: NodeJS.Platform
): string
{
  const defaultKeys = formatChordForDisplay(binding.keys, platform)
  const actions = binding.bindingActions ?? []
  const label = (action: PromptKeybinding) =>
    effectiveChordFor(action, lookup, platform) ?? 'unbound'
  const changed = (action: PromptKeybinding) =>
    label(action) !== defaultChordLabel(action, platform)
  if (!actions.some(changed)) return defaultKeys

  let effective: string
  if (actions.length <= 2)
  {
    effective = actions.map(label).join(' / ')
  }
  else
  {
    const half =
      changed('half-page-up') || changed('half-page-down')
        ? `${label('half-page-up')}·${label('half-page-down')}`
        : formatChordForDisplay('meta+↑↓', platform)
    const jump =
      changed('jump-top') || changed('jump-bottom')
        ? `${label('jump-top')}·${label('jump-bottom')}`
        : 'ctrl+home·end'
    effective = `${half} / ${jump}`
  }

  return showDefaults ? `${effective} (was ${defaultKeys})` : effective
}

export function keybindingInfos(
  overrides?: ReadonlyMap<string, string>,
  options: KeybindingDisplayOptions = {}
): KeybindingSummary[]
{
  const platform = options.platform ?? process.platform
  const showDefaults = options.showDefaults === true
  return RAW_KEYBINDINGS.map((binding) => ({
    ...binding,
    keys: formatBindingRowKeys(binding, overrides, showDefaults, platform),
    description: formatChordForDisplay(binding.description, platform),
  }))
}

export const KEYBINDINGS: readonly KeybindingSummary[] = keybindingInfos()

export function matchPromptKeybinding(
  input: string,
  key: KeybindingKey
): PromptKeybinding | undefined
{
  if (key.pageUp) return 'page-up'
  if (key.pageDown) return 'page-down'
  // transcript jumps: ctrl+home/end & meta+arrows stay clear of composer keys
  if (key.ctrl && key.home) return 'jump-top'
  if (key.ctrl && key.end) return 'jump-bottom'
  if (key.meta && key.upArrow) return 'half-page-up'
  if (key.meta && key.downArrow) return 'half-page-down'
  // ctrl+meta chords run only what an override gives them
  if (!key.ctrl || key.meta) return undefined

  const letter = input.toLowerCase()
  if (letter === 't') return 'toggle-thinking'
  if (letter === 'y') return 'toggle-permissions'
  if (letter === 'p') return 'open-palette'
  if (letter === 'o') return 'toggle-tool-output'
  // ctrl+g is the readline convention for "edit in external editor"
  if (letter === 'g') return 'open-editor'
  // ctrl+l: a reflexive "clear screen" press just opens a view esc closes
  if (letter === 'l') return 'open-transcript'
  return undefined
}

const NAVIGABLE_KEYS: ReadonlySet<string> = new Set([
  'pageup',
  'pagedown',
  'home',
  'end',
  'up',
  'down',
  'left',
  'right',
])

const FUNCTION_KEY_RE = /^f(?:[1-9]|1[0-2])$/

// actions an override may target; anything else in prefs is ignored here so a
// typo can never hijack composer input
const OVERRIDABLE_ACTIONS: ReadonlySet<string> = new Set(PROMPT_ACTIONS)

function parseCanonicalChord(chord: string): {
  ctrl: boolean
  meta: boolean
  shift: boolean
  key: string
}
{
  let rest = chord
  const ctrl = rest.startsWith('ctrl+')
  if (ctrl) rest = rest.slice(5)
  const meta = rest.startsWith('meta+')
  if (meta) rest = rest.slice(5)
  const shift = rest.startsWith('shift+')
  if (shift) rest = rest.slice(6)
  return { ctrl, meta, shift, key: rest }
}

// unmodified and shift-only printable keys stay reserved for typing & vi NORMAL
function isSupportedOverrideChord(chord: string): boolean
{
  const { ctrl, meta, shift, key } = parseCanonicalChord(chord)
  if (ctrl || meta) return true
  if (NAVIGABLE_KEYS.has(key) || FUNCTION_KEY_RE.test(key)) return true
  if (shift && key.length > 1 && key !== 'space') return true
  return false
}

// raw chord from the live event; normalizeChord canonicalizes the result, so
// '+' as final key rides the trailing-separator form ('ctrl++')
export function chordFromEvent(
  input: string,
  key: KeybindingKey
): string | null
{
  const mods: string[] = []
  if (key.ctrl) mods.push('ctrl')
  if (key.meta) mods.push('meta')
  if (key.shift) mods.push('shift')

  let base: string | null = null
  if (key.pageUp) base = 'pageup'
  else if (key.pageDown) base = 'pagedown'
  else if (key.home) base = 'home'
  else if (key.end) base = 'end'
  else if (key.upArrow) base = 'up'
  else if (key.downArrow) base = 'down'
  else if (key.leftArrow) base = 'left'
  else if (key.rightArrow) base = 'right'
  else if (key.return) base = 'enter'
  else if (key.tab) base = 'tab'
  else if (key.backspace) base = 'backspace'
  else if (key.delete) base = 'delete'
  else if (key.escape) base = 'escape'
  else if (key.functionKey) base = key.functionKey
  else if (input === ' ') base = 'space'
  else if (input.length === 1 && input !== '') base = input

  if (base === null) return null

  // unmodified and shift-only printable keys stay reserved for typing & vi NORMAL
  if (!key.ctrl && !key.meta && !NAVIGABLE_KEYS.has(base) && !key.functionKey)
  {
    if (!key.shift || base.length === 1 || base === 'space') return null
  }

  return [...mods, base].join('+')
}

// session chord overrides win before matchPromptKeybinding; unknown actions
// and malformed chords fall through to defaults untouched
export function resolveOverrideAction(
  input: string,
  key: KeybindingKey,
  overrides?: ReadonlyMap<string, string>
): PromptKeybinding | undefined
{
  if (!overrides || overrides.size === 0) return undefined

  const raw = chordFromEvent(input, key)
  if (raw === null) return undefined

  const canonical = normalizeChord(raw)
  if (canonical === null) return undefined

  const action = overrides.get(canonical)
  if (action !== undefined && OVERRIDABLE_ACTIONS.has(action))
  {
    return action as PromptKeybinding
  }
  return undefined
}

export function isActionMatch(
  action: PromptKeybinding,
  input: string,
  key: KeybindingKey,
  overrides?: ReadonlyMap<string, string>
): boolean
{
  return (
    (resolveOverrideAction(input, key, overrides) ??
      matchPromptKeybinding(input, key)) === action
  )
}

// keep structural parsing reusable; runtime consumption additionally rejects
// actions and chords the composer cannot honor
export function resolveKeybindingConfig(raw: unknown): {
  overrides: KeybindingOverride[]
  lookup: Map<string, string>
  conflicts: string[]
  errors: string[]
}
{
  const parsed = parseKeybindingOverrides(raw ?? [])
  const overrides: KeybindingOverride[] = []
  const errors = [...parsed.errors]
  for (const entry of parsed.overrides)
  {
    const chord = normalizeChord(entry.chord)
    if (!OVERRIDABLE_ACTIONS.has(entry.action))
    {
      errors.push(`unknown keybinding action: ${entry.action}`)
      continue
    }
    if (chord === null || !isSupportedOverrideChord(chord))
    {
      errors.push(`unsupported keybinding chord: ${entry.chord}`)
      continue
    }
    if (chord === 'ctrl+c' || chord === 'ctrl+z')
    {
      errors.push(`reserved keybinding chord: ${entry.chord}`)
      continue
    }
    overrides.push({ action: entry.action, chord })
  }
  return { overrides, ...buildChordLookup(overrides), errors }
}
