// src/tui/commands/runtime-output.ts
// format permission, MCP, and theme runtime command output

import chalk from 'chalk'
import type { ToolGrantRecord } from '../../config/tool-grants.js'
import type { McpServerStatus, McpStatus } from '../../mcp/types.js'
import { HOSTED_PROVIDERS } from '../../providers/model-ref.js'
import type { ListedModelsByBackend } from '../../providers/router.js'
import {
  formatSkippedSkill,
  PERSONAL_SKILLS_HINT,
  skillDisplayFields,
} from '../../skills/discover.js'
import {
  canonicalSkillName,
  type SkillIndex,
  type SkillRecord,
} from '../../skills/types.js'
import {
  colorStyle,
  getTheme,
  style,
  type Role,
  type RoleColor,
} from '../theme.js'
import { THEMES } from '../themes.js'
import { toErrorMessage } from '../../utils/errors.js'
import { pluralize } from '../../utils/pluralize.js'
import { hostedListingGap } from '../model/model-picker.js'
import { sanitizeUntrustedText } from '../transcript/sanitize.js'
import { coralHeader } from './output.js'

function formatRejectedSkill(record: SkillRecord): string
{
  const { name, source, root } = skillDisplayFields(record)
  return `    ${style('warning')('Rejected collision:')} ${name}  ${source}\n      ${style('muted')(root)}`
}

// keep MCP availability copy consistent across status and mode formatters
export function describePermissionMode(yolo: boolean): string
{
  return yolo
    ? 'yolo (auto-approve gated; denies stay blocked; exact pre-trusted MCP subset)'
    : 'ask (prompt before gated calls; full permitted MCP allowlists)'
}

export function formatPermissionsHelp(yolo: boolean): string
{
  const current = yolo ? 'yolo' : 'ask'
  const description = yolo
    ? 'auto-approve gated calls; always_deny stays blocked; exact pre-trusted MCP yoloTools only'
    : 'prompt before writes, shell commands, & MCP tools'
  return (
    `Permission mode: ${chalk.bold(current)} (${description})\n\n` +
    `  ${style('user')('/permissions ask')}             — prompt before gated calls; full permitted MCP allowlists\n` +
    `  ${style('user')('/permissions yolo')}            — auto-approve gated calls; exact pre-trusted MCP yoloTools only\n` +
    `  ${style('user')('/permissions grants')}          — list this workspace's persistent tool grants\n` +
    `  ${style('user')('/permissions revoke <tool>')}   — forget a grant (or ${chalk.bold('all')}); the tool prompts again\n` +
    `  ${style('muted')('ctrl+y')}                       — quick toggle`
  )
}

// grants are user-owned per-workspace state, so always say which workspace
export function formatToolGrants(
  records: readonly ToolGrantRecord[],
  workspace: string
): string
{
  const where = sanitizeUntrustedText(workspace)
  if (records.length === 0)
  {
    return `No persistent tool grants for ${where}\n${style('muted')('Press (p) on a tool approval to remember it for this workspace.')}`
  }
  const lines = records.map(
    (record) =>
      `  ${style('warning')(record.toolName)}  ${style('muted')(`granted ${record.approvedAt}`)}`
  )
  return `Persistent tool grants for ${where}:\n${lines.join('\n')}\n${style('muted')('/permissions revoke <tool> forgets one; /permissions revoke all forgets every grant here.')}`
}

export function formatToolGrantRevoked(
  toolName: string,
  revoked: boolean
): string
{
  const name = sanitizeUntrustedText(toolName)
  return revoked
    ? `Revoked the workspace grant for ${chalk.bold(name)}; it prompts again on its next call.`
    : `No workspace grant for ${chalk.bold(name)}. Any session grant for it was dropped.`
}

export function formatToolGrantUnknown(toolName: string): string
{
  const name = sanitizeUntrustedText(toolName)
  return `No tool is named ${chalk.bold(name)}. Check the spelling: names are case-sensitive.`
}

export function formatToolGrantsRevoked(revoked: {
  workspace: number
  session: number
}): string
{
  const kinds = (['workspace', 'session'] as const)
    .filter((kind) => revoked[kind] > 0)
    .map((kind) => pluralize(revoked[kind], `${kind} grant`))
  return kinds.length === 0
    ? 'No workspace or session tool grants to revoke.'
    : `Revoked ${kinds.join(' & ')}; those tools prompt again on their next call.`
}

export function formatToolGrantRevokeUsage(): string
{
  return `Usage: ${style('user')('/permissions revoke <tool>')} (one tool at a time) or ${style('user')('/permissions revoke all')}`
}

export function formatPermissionsExtraWords(mode: string): string
{
  return `Nothing changed. Usage: ${style('user')(`/permissions ${mode}`)} with nothing after it`
}

export function formatPermissionModeChange(yolo: boolean): string
{
  return yolo
    ? `Permission mode → ${style('warning').bold('yolo')} (approval-gated calls auto-approved; always_deny stays blocked; exact pre-trusted MCP yoloTools start on the next chat turn)`
    : `Permission mode → ${chalk.bold('ask')} (prompt before gated calls; full permitted MCP allowlists start on the next chat turn)`
}

export function formatPermissionModeUnchanged(yolo: boolean): string
{
  return yolo
    ? `Permission mode is already ${style('warning').bold('yolo')} (exact pre-trusted MCP yoloTools only)`
    : `Permission mode is already ${chalk.bold('ask')}`
}

export function formatPermissionModeLocked(): string
{
  return 'Permission mode is locked while a turn or command is running.'
}

export function formatUnknownPermissionMode(mode: string): string
{
  return (
    `Unknown permission mode: "${mode}"\n` +
    `Valid: ${['ask', 'yolo', 'grants', 'revoke'].map((name) => style('user')(name)).join(', ')}`
  )
}

function formatMcpServer(status: McpServerStatus): string[]
{
  const clean = sanitizeUntrustedText
  const configured = status.configuredTools.map(clean).join(', ') || '(none)'
  const yolo = status.yoloTools.map(clean).join(', ') || '(none)'
  const available = status.availableTools.map(clean).join(', ') || '(none)'
  const envNames = status.passEnv.map(clean).join(', ') || '(none)'
  const state =
    status.state === 'ready'
      ? style('success')(status.state)
      : status.state === 'configured'
        ? style('muted')(status.state)
        : style('warning')(status.state)
  const lines = [
    `  ${style('user')(clean(status.alias))}  ${state}`,
    `    Executable: ${status.executable ? clean(status.executable) : '(not resolved)'}`,
    `    Working dir: ${clean(status.launchCwd)}`,
    ...(status.env && Object.keys(status.env).length > 0
      ? [
          `    Env values:  ${Object.entries(status.env)
            .sort(([left], [right]) =>
              left < right ? -1 : left > right ? 1 : 0
            )
            .map(([key, value]) => `${clean(key)}=${clean(value)}`)
            .join(', ')}`,
        ]
      : []),
    `    Env names:   ${envNames}`,
    `    Ask tools:   ${configured}`,
    `    Yolo tools:  ${yolo}`,
    `    Available:   ${available}`,
  ]

  const pushField = (label: string, value: string) =>
  {
    const [first = '', ...rest] = clean(value).split('\n')
    lines.push(`    ${label}${first}`)
    for (const continuation of rest)
    {
      lines.push(`${' '.repeat(17)}${continuation}`)
    }
  }

  if (status.message) pushField('Detail:      ', status.message)
  if (status.stderr) pushField('Stderr:      ', status.stderr)
  return lines
}

export function formatMcpStatus(status: McpStatus): string
{
  const lines = [
    coralHeader('MCP status'),
    '',
    `  Mode: ${status.mode === 'yolo' ? style('warning')('yolo') : chalk.bold(status.mode)}`,
  ]
  if (status.mode === 'yolo')
  {
    lines.push(
      style('warning')(
        '  Only exact yoloTools with current persisted launch trust can start.'
      ),
      style('muted')(
        '  Missing or stale trust is skipped without prompting; switch to ask and send a turn to review it.'
      )
    )
  }

  for (const issue of status.configIssues)
  {
    const server = issue.server
      ? `${sanitizeUntrustedText(issue.server)}: `
      : ''
    lines.push(
      style('warning')(
        `  Config issue: ${server}${sanitizeUntrustedText(issue.message)}`
      )
    )
  }
  if (status.servers.length === 0)
  {
    if (status.configIssues.length === 0)
    {
      lines.push(
        style('muted')('  No MCP servers are configured in ~/.coral.json.')
      )
    }
    return lines.join('\n')
  }

  lines.push('')
  for (const [index, server] of status.servers.entries())
  {
    if (index > 0) lines.push('')
    lines.push(...formatMcpServer(server))
  }
  lines.push(
    '',
    style('muted')(
      '  Restart Coral to apply config changes. /new keeps the current config.'
    )
  )
  return lines.join('\n')
}

export function formatSkillsStatus(skills: SkillIndex): string
{
  const lines = [coralHeader('skills'), '']
  const skipped = skills.skipped.map((entry) =>
    style('warning')(`  ${formatSkippedSkill(entry)}`)
  )
  if (skills.size === 0)
  {
    lines.push(
      style('muted')(`  No skills installed. ${PERSONAL_SKILLS_HINT}`),
      ...skipped
    )
    return lines.join('\n')
  }

  const collisions = new Map(
    skills.collisions.map((collision) => [collision.canonicalName, collision])
  )
  for (const [index, skill] of skills.records.entries())
  {
    if (index > 0) lines.push('')
    const { name, source, root, description } = skillDisplayFields(skill)
    lines.push(
      `  ${style('user')(name)}  ${style('muted')(source)}`,
      `    ${style('muted')(root)}`,
      `    ${description}`
    )
    const collision = collisions.get(canonicalSkillName(skill.name))
    for (const rejected of collision?.rejected ?? [])
    {
      lines.push(formatRejectedSkill(rejected))
    }
  }
  if (skipped.length > 0) lines.push('', ...skipped)
  lines.push(
    '',
    style('muted')(
      '  Type /name to run a skill. /skills does not load a package.'
    )
  )
  return lines.join('\n')
}

// a hosted model cannot be pulled, so its message names the key or the name
export function formatModelNotFound(
  requested: string,
  listed: ListedModelsByBackend
): string
{
  const picker = `Use ${style('user')('/model')} to open the picker`
  // a bare "anthropic/" is not a full ref but still asks for that provider
  const provider = HOSTED_PROVIDERS.find((name) =>
    requested.startsWith(`${name}/`)
  )
  if (!provider)
  {
    // an Ollama outage hides local models, so none can be called missing
    return listed.backends.ollama
      ? `Model "${requested}" not found.\n${picker}, or pull it first.`
      : `Failed to fetch models: ${sanitizeUntrustedText(toErrorMessage(listed.ollamaError ?? 'Ollama did not answer'))}`
  }
  const gap = hostedListingGap(provider, listed)
  return gap
    ? `Model "${requested}" is not available.\n${sanitizeUntrustedText(gap)}`
    : `Model "${requested}" is not in the ${provider}/ listing; check the name.\n${picker}.`
}

function swatch(color: RoleColor): string
{
  return colorStyle(color)('●')
}

const SWATCH_ROLES: Role[] = ['primary', 'accent', 'user', 'code', 'muted']

export function formatThemeList(): string
{
  const current = getTheme()
  const maxName = Math.max(...THEMES.map((theme) => theme.name.length))
  const lines: string[] = [coralHeader('themes'), '']
  for (const theme of THEMES)
  {
    const dots = SWATCH_ROLES.map((role) => swatch(theme.roles[role])).join(' ')
    const marker = theme === current ? style('primary')('›') : ' '
    lines.push(
      `${marker} ${dots}  ${theme.name.padEnd(maxName)}  ${style('muted')(theme.description)}`
    )
  }
  lines.push('')
  lines.push(style('muted')(`Switch with ${style('user')('/theme <name>')}`))
  return lines.join('\n')
}
