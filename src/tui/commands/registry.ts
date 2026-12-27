// src/tui/commands/registry.ts
// canonical slash-command order, parser, and dispatcher

import chalk from 'chalk'
import {
  canonicalSkillName,
  type SkillIndex,
  type SkillRecord,
} from '../../skills/types.js'
import { excerpt } from '../../utils/ellipsize.js'
import {
  sanitizeUntrustedLine,
  sanitizeUntrustedText,
} from '../../utils/untrusted-text.js'
import {
  keybindingInfos as sharedKeybindingInfos,
  type KeybindingDisplayOptions,
  type KeybindingSummary,
} from '../input/keybindings.js'
import type { CommandSummary } from '../prompt/completion.js'
import { style } from '../theme.js'
import { conversationCommands } from './conversation.js'
import {
  COMMAND_SECTIONS,
  type Command,
  type CommandContext,
  type CommandInfo,
  type ParsedCommand,
} from './contracts.js'
import { coralHeader, systemBlock } from './output.js'
import { runtimeCommands } from './runtime.js'
import { sessionCommands } from './sessions.js'
import { workspaceCommands } from './workspace.js'
import { jobsCommand } from './jobs.js'
import { transcriptCommand } from './transcript.js'

const SKILL_DETAIL_MAX = 80

export interface SlashSkillResolution
{
  kind: 'skill'
  record: SkillRecord
  args: string
  prompt: string
}

// parse one slash command from terminal input; paths & code comments (//, /*)
// return null so App sends them as ordinary messages
export function parseCommand(input: string): ParsedCommand | null
{
  const trimmed = input.trim()
  if (!trimmed.startsWith('/')) return null

  const withoutSlash = trimmed.slice(1)
  if (!withoutSlash) return null

  const nameEnd = withoutSlash.search(/\s/)
  const name = nameEnd === -1 ? withoutSlash : withoutSlash.slice(0, nameEnd)
  if (!name || /^(?:\*|\S*\/)/.test(name)) return null

  return {
    name,
    args: nameEnd === -1 ? '' : withoutSlash.slice(nameEnd).trim(),
  }
}

// resolve a canonical command name or alias
function findCommand(
  name: string,
  registered: readonly Command[]
): Command | undefined
{
  const lower = name.toLowerCase()
  return registered.find(
    (command) =>
      command.name === lower ||
      command.aliases?.some((alias) => alias === lower)
  )
}

// /help reflects this module's canonical order
const helpCommand: Command = {
  name: 'help',
  description: 'List available commands & keybindings',
  execute(_args, ctx)
  {
    const lines: string[] = [coralHeader('available commands'), '']

    for (const command of commands)
    {
      const section = COMMAND_SECTIONS[command.name]
      if (section)
      {
        if (command !== commands[0]) lines.push('')
        lines.push(`  ${chalk.bold(section)}`)
      }
      const aliases = command.aliases?.length
        ? style('muted')(
            ` (${command.aliases.map((alias) => `/${alias}`).join(', ')})`
          )
        : ''
      lines.push(
        `  ${style('user')(`/${command.name}`)}${aliases}  ${style('muted')(command.description)}`
      )
    }

    const agent = ctx.agent as {
      hasTool?: (name: string) => boolean
      getSkills?: () => SkillIndex
    }
    const skillInfos =
      agent.hasTool?.('skill') === false
        ? []
        : skillCommandInfos(agent.getSkills?.()?.records ?? [])
    if (skillInfos.length > 0)
    {
      lines.push('', `${style('muted')('- skills')}`, '')
      for (const skill of skillInfos)
      {
        lines.push(
          `  ${style('user')(`/${skill.name}`)}  ${style('muted')(skill.description)}`
        )
      }
    }

    lines.push('', `${style('muted')('— keybindings')}`, '')
    const bindings = sharedKeybindingInfos(ctx.chordOverrides)
    const keyWidth = Math.max(
      8,
      ...bindings.map((binding) => binding.keys.length)
    )
    for (const binding of bindings)
    {
      lines.push(
        `  ${style('user')(binding.keys.padEnd(keyWidth))} ${style('muted')(binding.description)}`
      )
    }

    lines.push(
      '',
      style('muted')(
        'Type /command to run. Skill names start a chat turn; other commands are not sent to the model.'
      )
    )
    ctx.pushOutput(systemBlock(lines.join('\n')))
  },
}

// preserve this exact order across help, completion, palette, and dispatch
const commands: readonly Command[] = [
  helpCommand,
  {
    name: 'queue',
    description:
      'List queued messages or pause/resume/edit/remove/clear pending work',
    execute: (args, ctx) => ctx.manageQueue(args),
  },
  conversationCommands.clear,
  conversationCommands.compact,
  runtimeCommands.status,
  runtimeCommands.mcp,
  runtimeCommands.skills,
  runtimeCommands.model,
  runtimeCommands.permissions,
  runtimeCommands.verify,
  runtimeCommands.think,
  runtimeCommands.theme,
  runtimeCommands.keybindings,
  conversationCommands.undo,
  conversationCommands.redo,
  workspaceCommands.diff,
  conversationCommands.copy,
  conversationCommands.export,
  conversationCommands.raw,
  conversationCommands.vim,
  conversationCommands.todo,
  workspaceCommands.index,
  sessionCommands.sessions,
  sessionCommands.resume,
  sessionCommands.rename,
  sessionCommands.new,
  jobsCommand,
  transcriptCommand,
  runtimeCommands.telemetry,
  runtimeCommands.exit,
]

const BUILTIN_NAMES = new Set<string>()
for (const command of commands)
{
  BUILTIN_NAMES.add(command.name)
  for (const alias of command.aliases ?? []) BUILTIN_NAMES.add(alias)
}

function skillCommandInfos(skills: readonly SkillRecord[]): CommandInfo[]
{
  return skills
    .filter((record) => !BUILTIN_NAMES.has(canonicalSkillName(record.name)))
    .map((record) => ({
      name: sanitizeUntrustedText(record.name),
      aliases: [],
      description: excerpt(
        sanitizeUntrustedLine(record.description),
        SKILL_DETAIL_MAX
      ),
    }))
}

export function commandCompletions(
  skills?: SkillIndex,
  skillToolAvailable = true
): CommandSummary[]
{
  return commandInfos(skills, skillToolAvailable).map((command) => ({
    name: command.name,
    description: command.description,
    aliases: command.aliases,
  }))
}

export function commandInfos(
  skills?: SkillIndex,
  skillToolAvailable = true
): CommandInfo[]
{
  return [
    ...commands.map((command) => ({
      name: command.name,
      aliases: command.aliases ?? [],
      description: command.description,
    })),
    ...(skillToolAvailable ? skillCommandInfos(skills?.records ?? []) : []),
  ]
}

export function formatSkillInvokePrompt(
  record: SkillRecord,
  extra = ''
): string
{
  const lead = `Use the skill tool to load \`${record.name}\` and follow its instructions.`
  const trimmed = extra.trim()
  return trimmed ? `${lead}\n\n${trimmed}` : lead
}

// built-ins win; otherwise only an exact case-folded skill name runs, so a
// short or mistyped command can never start a model turn by prefix
export function resolveSlashSkill(
  input: string,
  skills: SkillIndex,
  skillToolAvailable = true
): SlashSkillResolution | null
{
  if (!skillToolAvailable) return null
  const parsed = parseCommand(input)
  if (!parsed || !parsed.name) return null
  const query = canonicalSkillName(parsed.name)
  if (BUILTIN_NAMES.has(query)) return null

  const record = skills.get(query)
  if (!record) return null
  return {
    kind: 'skill',
    record,
    args: parsed.args,
    prompt: formatSkillInvokePrompt(record, parsed.args),
  }
}

export function keybindingInfos(
  overrides?: ReadonlyMap<string, string>,
  options?: KeybindingDisplayOptions
): KeybindingSummary[]
{
  return sharedKeybindingInfos(overrides, options)
}

// dispatch slash input and report whether it was consumed
export async function dispatchCommand(
  input: string,
  ctx: CommandContext
): Promise<boolean>
{
  const parsed = parseCommand(input)
  if (!parsed) return false

  const command = findCommand(parsed.name, commands)
  if (!command)
  {
    ctx.pushOutput(
      systemBlock(
        `Unknown command: /${parsed.name}\n` +
          `Type ${style('user')('/help')} to see available commands.`
      )
    )
    return true
  }

  await command.execute(parsed.args, ctx)
  return true
}
