// src/tui/run/approval-box.ts
// tool and MCP launch approval panels with bounded viewport rendering

import chalk, { type ChalkInstance } from 'chalk'
import wrapAnsi from 'wrap-ansi'
import type { McpLaunchApprovalRequest } from '../../mcp/types.js'
import {
  getBuiltInToolRegistration,
  presentCommand,
  PRESENTATION_SUMMARY_TRUNCATION,
} from '../../tools/catalog.js'
import type { ToolCallPresentation } from '../../tools/tool.js'
import { formatWritePath } from '../../shared/workspace-path.js'
import { ellipsize, trimTrailingHighSurrogate } from '../../utils/ellipsize.js'
import { renderUnifiedDiff } from '../transcript/diff.js'
import { summarizeToolArgs } from '../transcript/transcript.js'
import {
  chip,
  fork,
  panelBottom,
  panelInnerWidth,
  panelRow,
  panelTop,
  trunk,
  type Panel,
} from '../paint.js'
import { getTheme, getThemeGeneration, style, type Role } from '../theme.js'
import { sanitizeUntrustedText } from '../transcript/sanitize.js'
import {
  closeDiffLine,
  flattenUntrustedText,
  hasHiddenControls,
  revealUntrustedText,
  stringifyForDisplay,
} from '../../utils/untrusted-text.js'
import { padEnd, physicalLines, truncateLine, visibleWidth } from '../wrap.js'
import type { CoralKey } from '../input/terminal-input.js'
import { appendDraftInput, deleteDraftGrapheme } from '../prompt/grapheme.js'
import { REJECTION_REASON_MAX_CHARS } from '../../utils/limits.js'

const MAX_APPROVAL_TOOL_NAME_CHARS = 256

// a wide list puts every grant in one column once that column is this wide
const GRANT_COLUMN_MIN_WIDTH = 50
// the list form must leave this much of a longer body on screen
const LIST_BODY_ROWS = 4

// ansi colors can vanish on some terminal palettes, so what a user approves
// keeps the terminal's own foreground; borders & diff signs stay colored
const usesAnsiPalette = (): boolean =>
  chalk.level === 1 || 'ansi' in getTheme().roles.code

const approvalInk = (role: Role): ChalkInstance =>
  usesAnsiPalette() ? chalk : style(role)

export type ApprovalKeyAction =
  'approve' | 'always' | 'persist' | 'reason' | 'reject' | 'abort' | 'locked'

// modifier shortcuts must never become a plain affirmative answer
export function resolveApprovalKey(
  kind: 'tool' | 'mcp' | 'doom',
  input: string,
  key: Pick<CoralKey, 'ctrl' | 'meta' | 'escape'>
): ApprovalKeyAction | undefined
{
  const letter = input.toLowerCase()
  if (key.ctrl && letter === 'c') return 'abort'
  if (key.ctrl && letter === 'y') return 'locked'
  if (key.escape) return kind === 'mcp' ? 'abort' : 'reject'
  if (key.ctrl || key.meta) return undefined
  if (letter === 'y') return 'approve'
  // tool prompts open the reason row on n; esc stays the one-key reject
  if (letter === 'n') return kind === 'tool' ? 'reason' : 'reject'
  if (letter === 'a' && kind === 'tool') return 'always'
  if (letter === 'p' && kind === 'tool') return 'persist'
  return undefined
}

const CONTROL_CHARACTER = /\p{Cc}/u

// last-row hint for a typed character this prompt does not take, such as one
// from another keyboard layout; it only names the choices & answers nothing
export function unmatchedKeyHint(
  { choices, hint }: PromptBoxContent,
  input: string,
  key: Pick<CoralKey, 'ctrl' | 'meta' | 'escape'>
): string | undefined
{
  if (key.ctrl || key.meta || key.escape) return undefined
  if (!input || CONTROL_CHARACTER.test(input)) return undefined
  const keys = choices.map((choice) => choice.key)
  if (keys.includes(input.toLowerCase())) return undefined
  // the keys come first, so a narrow row cuts the rest
  return `use Latin ${keys.join('/')} · ${hint}`
}

export type RejectReasonStep =
  | { kind: 'edit'; draft: string }
  | { kind: 'submit' }
  | { kind: 'reject' }
  | { kind: 'exit' }
  | { kind: 'ignore' }

// keys while a rejection reason is typed: enter sends it, esc rejects w/o one,
// backspace on an empty draft returns to the choices, and printable input of
// any length is appended because fast typing arrives as one token
export function reduceRejectReasonKey(
  draft: string,
  input: string,
  key: Pick<
    CoralKey,
    'return' | 'escape' | 'backspace' | 'delete' | 'ctrl' | 'meta' | 'tab'
  >
): RejectReasonStep
{
  if (key.return) return { kind: 'submit' }
  if (key.escape) return { kind: 'reject' }
  if (key.backspace || key.delete)
  {
    if (!draft) return { kind: 'exit' }
    return { kind: 'edit', draft: deleteDraftGrapheme(draft) }
  }
  if (key.ctrl || key.meta || key.tab || !input) return { kind: 'ignore' }
  const next = appendDraftInput(draft, input)
  if (next === draft) return { kind: 'ignore' }
  if (next.length <= REJECTION_REASON_MAX_CHARS)
    return { kind: 'edit', draft: next }
  return {
    kind: 'edit',
    draft: trimTrailingHighSurrogate(next.slice(0, REJECTION_REASON_MAX_CHARS)),
  }
}

// one pinned row that replaces the choices while a reason is typed
export function formatRejectReasonRow(draft: string, width: number): string
{
  const label = chalk.bold('reason ›')
  const room = Math.max(width - visibleWidth(label) - 2, 1)
  if (!draft)
  {
    return `${label} ${style('muted')(
      truncateLine(
        'why? enter rejects · esc rejects without a reason · backspace returns',
        room
      )
    )}`
  }
  let tail = draft
  if (visibleWidth(tail) > room)
  {
    const chars = Array.from(draft)
    while (chars.length > 0 && visibleWidth(`…${chars.join('')}`) > room)
    {
      chars.shift()
    }
    tail = `…${chars.join('')}`
  }
  return `${label} ${tail}▌`
}

// one key the prompt accepts, what it does & how far that reaches
interface PromptChoice
{
  key: string
  label: string
  grant?: string
  // says more than this one call: standing grants, or a call to look twice at
  warn?: 'choice' | 'grant'
}

// logical prompt content: title & choices stay pinned while the body scrolls
export interface PromptBoxContent
{
  label: string
  titleLines: string[]
  bodyLines: string[]
  choices: PromptChoice[]
  // plain key hint for the last screen row
  hint: string
}

// the transcript caps a summary; whoever approves the call has to see all of it
function uncutSummary(
  toolName: string,
  args: Record<string, unknown>,
  summary: string
): string
{
  if (!summary.endsWith(PRESENTATION_SUMMARY_TRUNCATION)) return summary
  const whole = toolName === 'git_commit' ? args.message : undefined
  return typeof whole === 'string' ? whole : stringifyForDisplay(args, 2)
}

// hidden controls are shown escaped so every byte that will run is on screen
function formatApprovalArgs(
  toolName: string,
  args: Record<string, unknown>,
  presentation?: ToolCallPresentation
): string
{
  // preserve the manager's dynamic-tool decision; do not infer it from a name
  // prefix
  if (presentation?.mcp)
    return revealUntrustedText(stringifyForDisplay(args, 2))
  // the header joins the lines of a command; here each one keeps its row
  if (toolName === 'bash' && typeof args.command === 'string')
    return `$ ${presentCommand(args.command)}`
  const summary =
    presentation?.summary !== undefined
      ? revealUntrustedText(uncutSummary(toolName, args, presentation.summary))
      : summarizeToolArgs(args, presentation)
  return toolName === 'bash' ? `$ ${summary}` : summary
}

function containsHiddenControls(value: unknown): boolean
{
  if (typeof value === 'string') return hasHiddenControls(value)
  if (Array.isArray(value)) return value.some(containsHiddenControls)
  if (typeof value === 'object' && value !== null)
  {
    return Object.entries(value).some(
      ([key, item]) => hasHiddenControls(key) || containsHiddenControls(item)
    )
  }
  return false
}

// the row above the choices when some of the text is shown escaped
function hiddenTextWarning(subject: string): string
{
  return approvalInk('warning')(
    `Warning: ${subject} contains control or invisible characters, shown escaped as \\xNN or \\u{...}.`
  )
}

// why a tool call reached approval; picks the grant text & offered actions
export interface ApprovalScope
{
  // a workspace-persisted (p) grant may be offered
  persistable?: boolean
  // the path leaves the workspace; (a) then covers only outside calls
  promoted?: boolean
  // a write to git internals or Coral control files; no grant is offered
  protectedPath?: boolean
  // the preview message names content that is not shown, so it stays pinned
  previewOmitted?: boolean
  // where a write or edit through a link really lands
  resolvedPath?: string
}

// each (a) covers only its own scope, so the text says which one is granted;
// mcp names are long & untrusted, so only built-ins are named here
function grantNotice(toolName: string, scope: ApprovalScope): string
{
  const builtIn = getBuiltInToolRegistration(toolName)
  const tool = builtIn ? toolName : 'this tool'
  if (scope.promoted)
    return `${tool} on outside-workspace paths only, for this session`
  return builtIn?.workspacePath
    ? `${tool} on workspace paths for this session, outside paths still ask`
    : `${tool} with any arguments for this session`
}

function approvalChoices(
  toolName: string,
  scope: ApprovalScope
): PromptChoice[]
{
  const approve = { key: 'y', label: 'approve' }
  const reject = { key: 'n', label: 'reject', grant: 'with a reason' }
  if (scope.protectedPath)
  {
    return [
      {
        ...approve,
        grant:
          'this call only, protected path (git internals or Coral control files), no grant covers it',
        warn: 'grant',
      },
      reject,
    ]
  }
  return [
    scope.promoted
      ? {
          ...approve,
          grant: 'this call only, outside the workspace',
          warn: 'grant',
        }
      : { ...approve, grant: 'this call only' },
    {
      key: 'a',
      label: 'allow always (session)',
      grant: grantNotice(toolName, scope),
      warn: 'choice',
    },
    ...(scope.persistable
      ? [
          {
            key: 'p',
            label: 'allow always (workspace)',
            grant: 'same grant, remembered for this workspace until revoked',
            warn: 'choice' as const,
          },
        ]
      : []),
    reject,
  ]
}

// a short argument such as a path can share the title's row; commands, mcp
// json, hidden characters & anything that would not fit whole go in the body
function titleSummary(
  toolName: string,
  args: Record<string, unknown>,
  presentation: ToolCallPresentation | undefined,
  room: number
): string | undefined
{
  const summary = presentation?.summary
  if (!summary || presentation?.mcp || toolName === 'bash') return undefined
  // summaries can arrive already escaped, so the raw arguments decide
  if (containsHiddenControls([args, summary])) return undefined
  if (/[\r\n\t]/.test(summary)) return undefined
  return visibleWidth(summary) <= room ? summary : undefined
}

// lines come back fully styled; render without an outer Ink color prop so the
// embedded diff colors survive
export function buildApprovalContent(
  toolName: string,
  args: Record<string, unknown>,
  width: number,
  diff?: string,
  previewMessage?: string,
  presentation?: ToolCallPresentation,
  scope: ApprovalScope = {}
): PromptBoxContent
{
  const innerWidth = panelInnerWidth(width)
  const cleanToolName = ellipsize(
    flattenUntrustedText(toolName),
    MAX_APPROVAL_TOOL_NAME_CHARS
  )
  const question = `Allow ${cleanToolName}?`
  const { resolvedPath } = scope
  const shown = resolvedPath
    ? {
        label: toolName,
        mcp: false,
        ...presentation,
        summary: formatWritePath(String(args.path), resolvedPath),
      }
    : presentation
  const summary = titleSummary(
    toolName,
    args,
    shown,
    innerWidth - visibleWidth(question) - 2
  )
  const titleLines = [
    chalk.bold(question) + (summary ? `  ${approvalInk('code')(summary)}` : ''),
  ]
  if (
    hasHiddenControls(toolName) ||
    containsHiddenControls([args, resolvedPath]) ||
    (diff !== undefined && hasHiddenControls(closeDiffLine(diff)))
  )
  {
    titleLines.push(hiddenTextWarning('this call'))
  }
  if (scope.previewOmitted && previewMessage)
    titleLines.push(
      approvalInk('warning')(flattenUntrustedText(previewMessage))
    )

  const details = summary ? '' : formatApprovalArgs(toolName, args, shown)
  const extra = diff
    ? renderUnifiedDiff(diff, innerWidth, usesAnsiPalette())
    : previewMessage && !scope.previewOmitted
      ? revealUntrustedText(previewMessage)
          .split('\n')
          .map((line) => style('muted')(line))
      : []
  return {
    label: 'tool approval',
    titleLines,
    bodyLines: [
      ...(details ? details.split('\n') : []),
      ...(details && extra.length > 0 ? [''] : []),
      ...extra,
    ],
    choices: approvalChoices(toolName, scope),
    hint: 'esc rejects · ctrl+c interrupts',
  }
}

function formatLaunchList(values: string[]): string
{
  if (values.length === 0) return '(none)'
  return values.map(revealUntrustedText).join(', ')
}

// show the complete launch identity before persisting trust
export function buildMcpApprovalContent(
  request: McpLaunchApprovalRequest
): PromptBoxContent
{
  const warn = approvalInk('warning')
  const body = [
    '',
    `Configured command: ${revealUntrustedText(request.command)}`,
    `Resolved executable: ${revealUntrustedText(request.executable)}`,
    `Arguments: ${revealUntrustedText(JSON.stringify(request.args))}`,
    `Working directory: ${revealUntrustedText(request.launchCwd)}`,
    ...(request.env && Object.keys(request.env).length > 0
      ? [
          `Literal environment values: ${formatLaunchList(
            Object.entries(request.env)
              .sort(([left], [right]) =>
                left < right ? -1 : left > right ? 1 : 0
              )
              .map(([key, value]) => `${key}=${value}`)
          )}`,
        ]
      : []),
    `Forwarded environment names: ${formatLaunchList(request.passEnv)}`,
    `Enabled tools: ${formatLaunchList(request.enabledTools)}`,
    `Yolo-eligible tools: ${formatLaunchList(request.yoloTools)}`,
    `Fingerprint: ${revealUntrustedText(request.fingerprint)}`,
    '',
    warn(
      'This process is not sandboxed & may access the host, filesystem, or network.'
    ),
    ...(request.yoloTools.length > 0
      ? [
          warn(
            'Non-denied yolo tools may run without per-call approval in yolo mode.'
          ),
        ]
      : []),
  ]
  const title = `Trust & launch MCP server "${revealUntrustedText(request.alias)}"?`
  return {
    label: 'MCP launch trust',
    titleLines: [
      ...title.split('\n').map((line) => chalk.bold(line)),
      ...(containsHiddenControls(request)
        ? [hiddenTextWarning('this server entry')]
        : []),
    ],
    bodyLines: body.flatMap((line) => line.split('\n')),
    choices: [
      { key: 'y', label: 'trust & launch' },
      { key: 'n', label: 'reject' },
    ],
    hint: 'esc/ctrl+c interrupts',
  }
}

// yes/no panel reused for the doom-loop pause
export function buildConfirmContent(
  message: string,
  label = 'confirm'
): PromptBoxContent
{
  return {
    label,
    titleLines: [],
    bodyLines: sanitizeUntrustedText(message).split('\n'),
    choices: [
      { key: 'y', label: 'continue' },
      { key: 'n', label: 'stop' },
    ],
    hint: 'esc stops · ctrl+c interrupts',
  }
}

// wrap w/o carrying the space at a break onto the next row
const wrapRows = (text: string, width: number): string[] =>
  wrapAnsi(text, width, { hard: true }).split('\n')

const choiceKey = ({ key, warn }: PromptChoice): string =>
  chip(warn === 'choice' && !usesAnsiPalette() ? 'warning' : 'text', key)

const choiceText = ({ label, warn }: PromptChoice): string =>
  (warn === 'choice' ? approvalInk('warning') : chalk).bold(label)

// styled per row, since a style does not carry over a line break
const grantStyle = ({ warn }: PromptChoice): ChalkInstance =>
  warn === 'grant' ? approvalInk('warning') : chalk

// choices hung on branches; grants share a column when it is wide enough,
// otherwise a grant that does not fit beside its action wraps below it
function choiceList(choices: PromptChoice[], width: number): string[]
{
  // branch & key chip
  const room = Math.max(width - 7, 1)
  const column = Math.max(...choices.map((c) => visibleWidth(c.label))) + 2
  const wide = room - column >= GRANT_COLUMN_MIN_WIDTH
  // the panel's own padding stands in for the branch's first column
  const hang = (branch: string): string => branch.replace(' ', '')

  return choices.flatMap((choice, i) =>
  {
    const last = i === choices.length - 1
    const text = choiceText(choice)
    const { grant = '' } = choice
    const ink = grantStyle(choice)
    const joined = grant ? `${text}  ${ink(grant)}` : text
    let rows = [joined]
    if (wide)
    {
      // a grant that needs two rows breaks at its comma
      const fits = visibleWidth(grant) <= room - column
      rows = wrapRows(
        fits ? grant : grant.replace(', ', ',\n'),
        room - column
      ).map((line, n) => padEnd(n ? '' : text, column) + ink(line))
    }
    else if (visibleWidth(joined) > room)
    {
      rows = [text, ink(grant)].flatMap((part) =>
        part ? wrapRows(part, room) : []
      )
    }
    const first = `${hang(fork(last, 'warning'))}${choiceKey(choice)} `
    const under = padEnd(last ? '' : hang(trunk('warning')), 7)
    return rows.map((row, n) => (n ? under : first) + row)
  })
}

// the same keys & grants as one paragraph, for prompts short on rows
function choiceParagraph(choices: PromptChoice[], width: number): string[]
{
  // hard spaces keep a key on the same row as its action while wrapping
  const items = choices.map((choice) =>
  {
    const key = `${choiceKey(choice)} `.replaceAll(' ', '\u00a0')
    const { grant } = choice
    return (
      key + choiceText(choice) + (grant ? `: ${grantStyle(choice)(grant)}` : '')
    )
  })
  return wrapRows(items.join('  '), width).map((row) =>
    row.replaceAll('\u00a0', ' ')
  )
}

export interface PromptBoxRender
{
  lines: string[]
  // highest valid scroll offset for the current geometry
  maxOffset: number
  // body rows shown per page, the page-key scroll step
  pageSize: number
}

interface PromptLayout
{
  titleLines: string[]
  bodyLines: string[]
  list: string[]
  paragraph: string[]
}

const layoutCache = new WeakMap<PromptBoxContent, Map<string, PromptLayout>>()

// scroll changes only the viewport slice, so retain wrapping for this content
function promptLayout(content: PromptBoxContent, width: number): PromptLayout
{
  let layouts = layoutCache.get(content)
  if (!layouts)
  {
    layouts = new Map()
    layoutCache.set(content, layouts)
  }
  const key = `${width}:${getThemeGeneration()}:${chalk.level}`
  const cached = layouts.get(key)
  if (cached) return cached

  const layout = {
    titleLines: physicalLines(content.titleLines, width),
    bodyLines: physicalLines(content.bodyLines, width),
    list: choiceList(content.choices, width),
    paragraph: choiceParagraph(content.choices, width),
  }
  layouts.set(key, layout)
  return layout
}

// edges, full title & choices, and up to bodyRows of the body
function pinnedPromptRows(
  layout: PromptLayout,
  choiceRows: string[],
  bodyRows: number
): number
{
  const body = Math.min(layout.bodyLines.length, bodyRows)
  return 2 + layout.titleLines.length + choiceRows.length + body
}

// the app admits a prompt only at this height and asks the renderer for it
// instead of re-wrapping the content itself
export function promptBoxMinRows(
  content: PromptBoxContent,
  width: number
): number
{
  const layout = promptLayout(content, panelInnerWidth(width))
  return pinnedPromptRows(layout, layout.paragraph, 1)
}

interface PromptViewport
{
  rows: string[]
  maxOffset: number
  pageSize: number
  // visible range, when part of the text is out of view
  position?: string
  // whether a row was kept free for the position
  indicator: boolean
}

// the title stays pinned while the body scrolls in what is left. the app only
// admits prompts whose full title & one body row fit; smaller direct renders
// scroll the title too, so everything stays reachable
function promptViewport(
  { titleLines, bodyLines }: PromptLayout,
  contentRows: number,
  scrollOffset: number
): PromptViewport
{
  const bodyRoom = contentRows - titleLines.length
  const pinTitle = bodyRoom >= Math.min(bodyLines.length, 1)
  const indicator = pinTitle
    ? bodyRoom >= 3 && bodyLines.length > bodyRoom
    : contentRows >= 2
  const viewportRows = Math.max(contentRows - (indicator ? 1 : 0), 0)
  const reserveBody = bodyLines.length > 0 && viewportRows > 1 ? 1 : 0
  const pinnedCount = pinTitle
    ? titleLines.length
    : Math.min(titleLines.length, Math.max(viewportRows - reserveBody, 0))
  const scrollable = [...titleLines.slice(pinnedCount), ...bodyLines]
  const bodyRows = Math.max(viewportRows - pinnedCount, 0)
  const maxOffset = Math.max(scrollable.length - bodyRows, 0)
  const offset = Math.min(Math.max(scrollOffset, 0), maxOffset)
  const visible = scrollable.slice(offset, offset + bodyRows)
  return {
    rows: [...titleLines.slice(0, pinnedCount), ...visible],
    maxOffset,
    pageSize: Math.max(visible.length, 1),
    indicator,
    ...(maxOffset > 0
      ? {
          position: `${offset + 1}-${offset + visible.length} of ${scrollable.length}`,
        }
      : {}),
  }
}

const SCROLL_KEYS = '↑/↓ · PgUp/PgDn'

// w/o a row to spare the tab says where the body stands, so text out of view is
// never silent; narrow tabs give up the scroll keys, then the wording
function promptTab(label: string, view: PromptViewport, width: number): string
{
  const { position, indicator } = view
  if (!position || indicator) return label
  const short = position.replace(' of ', '/')
  const forms = [
    `${label} · ${position} · ${SCROLL_KEYS}`,
    `${label} · ${position}`,
    `${label} · ${short}`,
  ]
  // the top edge keeps six columns for itself
  return forms.find((form) => visibleWidth(form) <= width - 6) ?? short
}

function positionRow({ position }: PromptViewport, width: number): string[]
{
  if (!position) return []
  const detailed = `lines ${position} · ${SCROLL_KEYS}`
  return [style('muted')(visibleWidth(detailed) <= width ? detailed : position)]
}

// frame content into at most maxRows terminal rows; title & choices stay
// pinned while the body scrolls behind a position indicator
export function renderPromptBox(
  content: PromptBoxContent,
  width: number,
  maxRows: number,
  scrollOffset: number,
  actionOverride?: string
): PromptBoxRender
{
  const rowLimit = Math.max(Math.floor(maxRows), 0)
  if (rowLimit === 0) return { lines: [], maxOffset: 0, pageSize: 1 }

  const innerWidth = panelInnerWidth(width)
  const layout = promptLayout(content, innerWidth)
  const listRows = pinnedPromptRows(layout, layout.list, LIST_BODY_ROWS)
  // the override is one row built per keystroke; the wrapping stays cached
  const choices = (
    actionOverride !== undefined
      ? [truncateLine(actionOverride, innerWidth)]
      : listRows <= rowLimit
        ? layout.list
        : layout.paragraph
  ).slice(0, Math.max(rowLimit - 2, 0))

  const bodyCount = layout.bodyLines.length
  const roomy =
    bodyCount > 0 && pinnedPromptRows(layout, choices, bodyCount) < rowLimit
  const view = promptViewport(
    layout,
    Math.max(rowLimit - 2 - choices.length, 0),
    scrollOffset
  )
  const panel: Panel = {
    fill: 'warn',
    width,
    tab: style('warning')(promptTab(content.label, view, width)),
    outline: 'warning',
  }
  const rows = [
    ...view.rows,
    ...(view.indicator ? positionRow(view, innerWidth) : []),
    ...(roomy ? [''] : []),
    ...choices,
  ]
  const lines = [
    panelTop(panel),
    ...rows.map((row) => panelRow(panel, row)),
    panelBottom(panel),
  ]
  return {
    lines: lines.slice(0, rowLimit),
    maxOffset: view.maxOffset,
    pageSize: view.pageSize,
  }
}
