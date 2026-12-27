// src/tui/commands/runtime.ts
// application-runtime and configuration commands

import chalk from 'chalk'
import type { ContextCap } from '../../agent/contracts.js'
import { isEmbeddingOnlyModel } from '../../config/model-controls.js'
import { loadPrefs, savePrefs } from '../../config/prefs.js'
import { parseThinkingOption } from '../../ollama/metadata.js'
import { parseModelRef } from '../../providers/model-ref.js'
import {
  createInferenceClient,
  type ListedModelsByBackend,
} from '../../providers/router.js'
import { getBuiltInToolRegistration } from '../../tools/catalog.js'
import { formatTelemetry, loadTelemetry } from '../../telemetry/store.js'
import type { ThinkingMode } from '../../types/inference.js'
import { coralHomePath } from '../../utils/coral-home.js'
import { toErrorMessage } from '../../utils/errors.js'
import { currentBranchLabel } from '../../utils/git.js'
import {
  revealUntrustedText,
  sanitizeUntrustedText,
} from '../../utils/untrusted-text.js'
import {
  computeTokensPerSecond,
  formatDurationNs,
  formatFrozenPrefixCoverage,
  formatTokenCount,
  formatTokensPerSecond,
} from '../shell/metrics.js'
import { getTheme, setTheme, style } from '../theme.js'
import { findTheme } from '../themes.js'
import type { Command, CommandContext } from './contracts.js'
import { committedSaveWarning, coralHeader, systemBlock } from './output.js'
import {
  chordLookupsEqual,
  effectiveOverridesByAction,
  keybindingInfos,
  resolveKeybindingConfig,
} from '../input/keybindings.js'
import { padEnd } from '../wrap.js'
import { sessionCostStatusLines } from '../shell/session-cost.js'
import {
  describePermissionMode,
  formatMcpStatus,
  formatModelNotFound,
  formatPermissionsExtraWords,
  formatPermissionsHelp,
  formatToolGrantRevoked,
  formatToolGrantUnknown,
  formatToolGrantRevokeUsage,
  formatToolGrants,
  formatToolGrantsRevoked,
  formatSkillsStatus,
  formatThemeList,
  formatUnknownPermissionMode,
} from './runtime-output.js'

// /status command

const statusCommand: Command = {
  name: 'status',
  description: 'Show model, session, token usage, & working directory',
  async execute(_args, ctx)
  {
    const cwd = ctx.getCwd()
    const model = ctx.activeModel
    const tokens = ctx.agent.getEstimatedTokens()
    const messages = ctx.agent.getMessageCount()
    const session = ctx.sessionLabelId ?? '(unsaved)'
    const permissions = describePermissionMode(ctx.yolo)
    const gitBranch = await currentBranchLabel(cwd, { signal: ctx.signal })
    const usage = ctx.agent.getTokenUsage()

    const controls = ctx.agent.getModelControls?.()
    const isHosted = parseModelRef(model).provider !== 'ollama'
    const thinkingStatus = controls?.thinkingLocked
      ? 'off (locked by --no-think)'
      : isHosted
        ? null
        : formatThinkingValue(controls?.thinking)

    const lines: string[] = [
      coralHeader('status'),
      '',
      `  Model:        ${style('output')(model)}`,
      ...(thinkingStatus
        ? [`  Thinking:     ${style('muted')(thinkingStatus)}`]
        : []),
      `  Permissions:  ${ctx.yolo ? style('warning')(permissions) : style('muted')(permissions)}`,
      `  Session:      ${style('muted')(session)}`,
      `  Messages:     ${style('muted')(String(messages))}`,
      `  Tokens (est): ${style('muted')(`~${formatTokenCount(tokens)}`)}`,
    ]
    // a measured or capped window names what set it
    const cap = ctx.agent.getContextCap()
    if (cap) lines.push(`  Context:      ${style('muted')(describeCap(cap))}`)
    lines.push(...sessionCostStatusLines(ctx.agent.getSessionCost()))

    // tokens the backend reported for main agent turns; titles & other
    // background requests only show up in the cost breakdown above
    if (usage.promptTokens > 0 || usage.completionTokens > 0)
    {
      lines.push(
        `  Prompt toks:  ${style('muted')(`${formatTokenCount(usage.promptTokens)} (agent turns)`)}`,
        `  Decode toks:  ${style('muted')(`${formatTokenCount(usage.completionTokens)} (agent turns)`)}`
      )
    }
    // prompt caching is what keeps resent history cheap
    if (usage.cachedPromptTokens > 0)
    {
      lines.push(
        `  Cached toks:  ${style('muted')(formatTokenCount(usage.cachedPromptTokens))}`
      )
    }
    // replayed reasoning the API discarded after Coral edited earlier turns
    if (usage.droppedThinkingBlocks > 0)
    {
      lines.push(
        `  Dropped thinking: ${style('muted')(String(usage.droppedThinkingBlocks))}`
      )
    }

    // cumulative throughput over the replies that reported a duration
    const avgPrefillTps = computeTokensPerSecond(
      usage.timedPromptTokens,
      usage.promptEvalDurationNs
    )
    const avgDecodeTps = computeTokensPerSecond(
      usage.timedCompletionTokens,
      usage.evalDurationNs
    )
    const prefillStr = formatTokensPerSecond(avgPrefillTps)
    const decodeStr = formatTokensPerSecond(avgDecodeTps)

    if (decodeStr)
    {
      lines.push(`  Decode speed: ${style('muted')(`${decodeStr} (avg)`)}`)
    }
    if (prefillStr)
    {
      lines.push(`  Prefill speed:${style('muted')(` ${prefillStr} (avg)`)}`)
    }

    // cumulative time Ollama spent generating this session
    const totalModelNs = usage.promptEvalDurationNs + usage.evalDurationNs
    if (totalModelNs > 0)
    {
      lines.push(
        `  Model time:   ${style('muted')(formatDurationNs(totalModelNs))}`
      )
    }

    const compactions = ctx.agent.getCompactionCount()
    if (compactions > 0)
    {
      lines.push(`  Compactions:  ${style('muted')(String(compactions))}`)
    }

    // frozen-prefix coverage — only meaningful once compaction has frozen blocks
    const frozen = ctx.agent.getFrozenPrefix()
    if (frozen.summaryBlocks > 0)
    {
      const coverage = formatFrozenPrefixCoverage(
        frozen.tokens,
        frozen.contextWindow,
        frozen.summaryBlocks
      )
      lines.push(`  Frozen prefix:${style('muted')(` ${coverage}`)}`)
    }

    // reliability-layer counters — only shown once something needed repair
    const reliability = ctx.agent.getReliabilityStats()
    const repairs = reliability.repairedToolCalls + reliability.nameRepairs
    const reliabilityTotal =
      repairs +
      reliability.stallNudges +
      reliability.validationFailures +
      reliability.editRepairs +
      reliability.reprompts +
      reliability.doomLoopTrips +
      reliability.verifyFlags +
      reliability.verifyReprompts
    if (reliabilityTotal > 0)
    {
      const parts = [
        `${repairs} tool-call`,
        `${reliability.stallNudges} nudge`,
        `${reliability.validationFailures} invalid-args`,
      ]
      if (reliability.editRepairs > 0)
      {
        parts.push(`${reliability.editRepairs} edit-fix`)
      }
      if (reliability.reprompts > 0)
      {
        parts.push(`${reliability.reprompts} reprompt`)
      }
      if (reliability.doomLoopTrips > 0)
      {
        parts.push(`${reliability.doomLoopTrips} loop`)
      }
      if (reliability.verifyFlags > 0)
      {
        parts.push(`${reliability.verifyFlags} verify-flag`)
      }
      if (reliability.verifyReprompts > 0)
      {
        parts.push(`${reliability.verifyReprompts} verify-fix`)
      }
      lines.push(`  Repairs:      ${style('muted')(parts.join(', '))}`)
    }

    if (ctx.agent.getVerifyEdits())
    {
      lines.push(
        `  Self-check:   ${style('muted')('on (verifies edits, retries on fail)')}`
      )
    }

    lines.push(`  CWD:          ${style('muted')(cwd)}`)
    for (const notice of ctx.agent.getProjectContextNotices())
    {
      lines.push(`  Notice:       ${style('warning')(notice)}`)
    }

    // the label reads this outside a repo
    if (gitBranch !== 'unknown')
    {
      lines.push(`  Git branch:   ${style('muted')(gitBranch)}`)
    }

    ctx.pushOutput(systemBlock(lines.join('\n')))
  },
}

function describeCap(cap: ContextCap): string
{
  const window = formatTokenCount(cap.window)
  const reasons = [
    cap.window < cap.native
      ? `model allows ${formatTokenCount(cap.native)}`
      : undefined,
    cap.source,
    cap.stale && `stale: ${cap.stale}`,
    cap.ignored && `measurement ignored: ${cap.ignored}`,
    cap.probeFailure &&
      cap.probeFailure !== cap.ignored &&
      `sized from system RAM: ${cap.probeFailure}`,
  ].filter(Boolean)
  return `${window}${cap.window < cap.native ? ' cap' : ''} (${reasons.join('; ')})`
}

// /mcp command

const mcpCommand: Command = {
  name: 'mcp',
  description: 'Show configured MCP server & tool status',
  execute(_args, ctx)
  {
    ctx.pushOutput(systemBlock(formatMcpStatus(ctx.agent.getMcpStatus())))
  },
}

// /skills command
const skillsCommand: Command = {
  name: 'skills',
  description: 'Show discovered skill packages',
  execute(_args, ctx)
  {
    ctx.pushOutput(systemBlock(formatSkillsStatus(ctx.agent.getSkills())))
  },
}

// /model command

const modelCommand: Command = {
  name: 'model',
  description: 'Switch to a different model (or open picker w/ no args)',
  async execute(args, ctx)
  {
    // no args — open the interactive model picker
    if (!args)
    {
      ctx.reopenModelPicker()
      return
    }

    const requestedModel = args.trim()

    // validate the model against every reachable backend
    ctx.pushOutput(systemBlock(`Looking up model: ${requestedModel}...`))

    const client = createInferenceClient(ctx.host)
    let listed: ListedModelsByBackend
    let availableModels: string[]
    let embeddingModels: string[]
    try
    {
      listed = await client.listModelsByBackend(ctx.signal)
      if (ctx.signal?.aborted)
      {
        ctx.pushTerminalOutput(systemBlock('Model switch interrupted'))
        return
      }
      const names = listed.models.map((m) => m.name.trim()).filter(Boolean)
      embeddingModels = names.filter((name) => isEmbeddingOnlyModel(name))
      availableModels = names.filter((name) => !isEmbeddingOnlyModel(name))
    }
    catch (err)
    {
      if (ctx.signal?.aborted)
      {
        ctx.pushTerminalOutput(systemBlock('Model switch interrupted'))
        return
      }
      ctx.pushOutput(
        systemBlock(`Failed to fetch models: ${toErrorMessage(err)}`)
      )
      return
    }

    // try exact match first, then prefix match
    const exactMatch = availableModels.find((name) => name === requestedModel)
    const prefixMatches = exactMatch
      ? []
      : availableModels.filter((name) => name.startsWith(requestedModel))

    const resolvedModel =
      exactMatch ?? (prefixMatches.length === 1 ? prefixMatches[0]! : null)

    if (!resolvedModel)
    {
      if (prefixMatches.length > 1)
      {
        const matchList = prefixMatches
          .slice(0, 10)
          .map((n) => `  ${n}`)
          .join('\n')
        ctx.pushOutput(
          systemBlock(
            `Ambiguous model name "${requestedModel}" — multiple matches:\n${matchList}\n\nBe more specific or use /model to open the picker.`
          )
        )
      }
      else if (
        isEmbeddingOnlyModel(requestedModel) ||
        embeddingModels.some(
          (name) => name === requestedModel || name.startsWith(requestedModel)
        )
      )
      {
        ctx.pushOutput(
          systemBlock(
            `Model "${requestedModel}" is an embedding model and cannot be used for chat.\n` +
              `Use ${style('user')('/model')} to pick a chat model.`
          )
        )
      }
      else
      {
        ctx.pushOutput(systemBlock(formatModelNotFound(requestedModel, listed)))
      }
      return
    }

    // skip if already using this model
    if (resolvedModel === ctx.activeModel)
    {
      ctx.pushOutput(systemBlock(`Already using ${resolvedModel}`))
      return
    }

    // switch in place while preserving conversation history
    const previousModel = ctx.activeModel
    try
    {
      if (ctx.signal?.aborted)
      {
        ctx.pushTerminalOutput(systemBlock('Model switch interrupted'))
        return
      }
      const result = await ctx.switchModel(resolvedModel)
      if (result.status === 'changed')
      {
        const warning = result.persistence
          ? committedSaveWarning(result.persistence, 'Model changed')
          : null
        ctx.pushTerminalOutput(
          systemBlock(`Switched model: ${previousModel} → ${resolvedModel}`),
          ...(warning ? [warning] : [])
        )
      }
      else if (result.status === 'unchanged')
      {
        ctx.pushOutput(systemBlock(`Already using ${resolvedModel}`))
      }
      else if (result.status === 'busy' && !ctx.signal?.aborted)
      {
        ctx.pushOutput(
          systemBlock('Another session transition is still running.')
        )
      }
      else if (result.status === 'aborted' || ctx.signal?.aborted)
      {
        ctx.pushTerminalOutput(systemBlock('Model switch interrupted'))
      }
    }
    catch (err)
    {
      if (ctx.signal?.aborted)
      {
        ctx.pushTerminalOutput(systemBlock('Model switch interrupted'))
        return
      }
      const msg = toErrorMessage(err)
      ctx.pushOutput(systemBlock(`Failed to switch model: ${msg}`))
    }
  },
}

// /permissions command

// mcp tools are matched by config, so a server that is not running counts too
function isKnownTool(name: string, ctx: CommandContext): boolean
{
  return (
    getBuiltInToolRegistration(name) !== undefined ||
    ctx.agent
      .getMcpStatus()
      .servers.some(({ alias, configuredTools }) =>
        configuredTools.some((tool) => name === `mcp__${alias}__${tool}`)
      )
  )
}

const permissionsCommand: Command = {
  name: 'permissions',
  aliases: ['perm', 'perms'],
  description:
    'Show or set permission mode (ask / yolo); list or revoke workspace grants',
  async execute(args, ctx)
  {
    if (!args)
    {
      ctx.pushOutput(systemBlock(formatPermissionsHelp(ctx.yolo)))
      return
    }

    const [verb = '', ...rest] = args.trim().split(/\s+/)
    const mode = verb.toLowerCase()

    if (rest.length > 0 && ['ask', 'yolo', 'grants'].includes(mode))
    {
      ctx.pushOutput(systemBlock(formatPermissionsExtraWords(mode)))
      return
    }

    if (mode === 'grants')
    {
      ctx.pushOutput(
        systemBlock(formatToolGrants(ctx.toolGrants.list(), ctx.getCwd()))
      )
      return
    }

    if (mode === 'revoke')
    {
      const [target] = rest
      if (!target || rest.length > 1)
      {
        ctx.pushOutput(systemBlock(formatToolGrantRevokeUsage()))
        return
      }
      if (target.toLowerCase() === 'all')
      {
        ctx.pushOutput(
          systemBlock(formatToolGrantsRevoked(ctx.toolGrants.revokeAll()))
        )
        return
      }
      // revoke first: a saved grant can outlive the tool it names
      const revoked = ctx.toolGrants.revoke(target)
      ctx.pushOutput(
        systemBlock(
          revoked || isKnownTool(target, ctx)
            ? formatToolGrantRevoked(target, revoked)
            : formatToolGrantUnknown(target)
        )
      )
      return
    }

    if (mode !== 'yolo' && mode !== 'ask')
    {
      ctx.pushOutput(systemBlock(formatUnknownPermissionMode(mode)))
      return
    }

    // the interactive-session owner emits no-op/success/failure output
    await ctx.setYolo(mode === 'yolo')
  },
}

// /verify command

const verifyCommand: Command = {
  name: 'verify',
  description: 'Toggle the post-edit self-check (off by default)',
  execute(args, ctx)
  {
    const arg = args.trim().toLowerCase()

    if (!arg)
    {
      const state = ctx.agent.getVerifyEdits() ? 'on' : 'off'
      ctx.pushOutput(
        systemBlock(
          `Self-check: ${chalk.bold(state)} — after an edit-producing turn, a ` +
            `read-only subagent reviews the changes against your request; on a ` +
            `FAIL the model gets one chance to fix them\n\n` +
            `  ${style('user')('/verify on')}   — review (& fix) edits before declaring done\n` +
            `  ${style('user')('/verify off')}  — skip the check (faster)`
        )
      )
      return
    }

    if (arg === 'on' || arg === 'off')
    {
      const enabled = arg === 'on'
      ctx.agent.setVerifyEdits(enabled)
      ctx.pushOutput(
        systemBlock(
          `Self-check → ${chalk.bold(arg)}${
            enabled ? ' (edits reviewed after each turn)' : ''
          }`
        )
      )
      return
    }

    ctx.pushOutput(
      systemBlock(
        `Unknown option: "${arg}"\n` +
          `Valid: ${style('user')('on')}, ${style('user')('off')}`
      )
    )
  },
}

// /think command

function formatThinkingValue(value: ThinkingMode | string | undefined): string
{
  if (value === undefined) return 'auto'
  if (String(value) === 'true') return 'on'
  if (String(value) === 'false') return 'off'
  return String(value)
}

const thinkCommand: Command = {
  name: 'think',
  description: 'Show or set Ollama thinking (/think [auto|value])',
  async execute(args, ctx)
  {
    const show = (message: string) => ctx.pushOutput(systemBlock(message))
    const raw = args.trim().toLowerCase()
    if (ctx.agent.getModelControls().thinkingLocked)
      return show('Thinking: off (locked by --no-think)')
    if (parseModelRef(ctx.activeModel).provider !== 'ollama')
      return show('Thinking controls only apply to local Ollama models.')

    if (!raw && !ctx.agent.getFrozenPrefix().contextWindow)
    {
      try
      {
        await ctx.agent.fetchContextWindow(ctx.signal)
      }
      catch (error)
      {
        if (ctx.signal?.aborted) return
        if (!ctx.agent.getModelControls().thinkingChoices.length)
          return show(sanitizeUntrustedText(toErrorMessage(error)))
      }
    }
    const { thinking, thinkingChoices } = ctx.agent.getModelControls()
    const choices = ['auto', ...thinkingChoices.map(formatThinkingValue)].join(
      ', '
    )
    if (!raw)
    {
      const rejected =
        thinking !== undefined && !thinkingChoices.includes(String(thinking))
      return show(
        `Thinking: ${formatThinkingValue(thinking)}${rejected ? ' (unsupported)' : ''}\nChoices: ${choices}`
      )
    }
    const option = raw === 'on' ? 'true' : parseThinkingOption(raw)
    if (
      raw !== 'auto' &&
      (!option || (thinkingChoices.length && !thinkingChoices.includes(option)))
    )
      return show(`Unsupported thinking value. Choices: ${choices}`)
    const mode = option === 'true' ? true : option === 'false' ? false : option
    try
    {
      const result = await ctx.setThinking(mode)
      if (result.status === 'changed' || result.status === 'unchanged')
        ctx.pushTerminalOutput(
          systemBlock(`Thinking: ${formatThinkingValue(mode)}`)
        )
      else if (result.status === 'busy')
        show('Another session transition is still running.')
      else if (result.status === 'aborted')
        ctx.pushTerminalOutput(systemBlock('Thinking update interrupted'))
    }
    catch (err)
    {
      if (!ctx.signal?.aborted)
        show(
          `Failed to update thinking: ${sanitizeUntrustedText(toErrorMessage(err))}`
        )
    }
  },
}

// /theme command

const themeCommand: Command = {
  name: 'theme',
  description: 'Show or switch the color theme',
  execute(args, ctx)
  {
    if (!args)
    {
      ctx.pushOutput(systemBlock(formatThemeList()))
      return
    }

    const theme = findTheme(args)

    if (!theme)
    {
      ctx.pushOutput(
        systemBlock(`Unknown theme: "${args.trim()}"\n\n${formatThemeList()}`)
      )
      return
    }

    if (theme === getTheme() && loadPrefs().theme === theme.name)
    {
      ctx.pushOutput(systemBlock(`Already using ${theme.label}`))
      return
    }

    // notify right after applying so cached rows repaint even if the save fails
    if (theme !== getTheme())
    {
      setTheme(theme)
      ctx.notifyThemeChanged()
    }
    try
    {
      savePrefs({ theme: theme.name })
    }
    catch (error)
    {
      ctx.pushOutput(
        systemBlock(
          `Theme → ${theme.label} (applied, but not saved to prefs: ${toErrorMessage(error)})`
        )
      )
      return
    }
    ctx.pushOutput(systemBlock(`Theme → ${theme.label} (saved to prefs)`))
  },
}

// /keybindings command

const keybindingsCommand: Command = {
  name: 'keybindings',
  description: 'Show effective keybindings & chord overrides',
  execute(_args, ctx)
  {
    const parsed = resolveKeybindingConfig(loadPrefs().keybindings)
    const { conflicts } = parsed
    const overrideByAction = effectiveOverridesByAction(parsed.lookup)
    const infos = keybindingInfos(parsed.lookup, { showDefaults: true })
    const keyWidth = Math.max(30, ...infos.map((info) => info.keys.length + 2))

    const lines = [coralHeader('keybindings'), '']
    for (const info of infos)
    {
      lines.push(
        `  ${style('code')(padEnd(info.keys, keyWidth))}${info.description}`
      )
    }

    const prefsPath = revealUntrustedText(coralHomePath('prefs.json'))
    lines.push(
      '',
      style('muted')(
        `overrides in ${prefsPath} -> "keybindings": [{ "action", "chord" }]`
      )
    )
    if (overrideByAction.size === 0)
    {
      lines.push('  none')
    }
    else
    {
      for (const [action, chords] of overrideByAction)
      {
        for (const chord of chords)
        {
          lines.push(`  ${chord} -> ${action}`)
        }
      }
    }
    if (conflicts.length > 0)
    {
      lines.push('', style('warning')('conflicts:'))
      for (const conflict of conflicts) lines.push(`  ! ${conflict}`)
    }
    if (parsed.errors.length > 0)
    {
      lines.push('', style('warning')('parse errors:'))
      for (const error of parsed.errors) lines.push(`  ! ${error}`)
    }
    if (
      ctx.chordOverrides &&
      !chordLookupsEqual(ctx.chordOverrides, parsed.lookup)
    )
    {
      lines.push(
        '',
        style('warning')(
          'prefs.json changed since startup — restart Coral to apply updated keybindings'
        )
      )
    }
    lines.push(
      '',
      style('muted')(
        'defaults stay active unless a chord replaces them; edits take effect after restart'
      )
    )
    ctx.pushOutput(systemBlock(lines.join('\n')))
  },
}

// /telemetry command

const telemetryCommand: Command = {
  name: 'telemetry',
  description: 'Show lifetime reliability counters per model',
  execute(_args, ctx)
  {
    const store = loadTelemetry()
    const lines = [coralHeader('telemetry'), '', ...formatTelemetry(store)]
    ctx.pushOutput(systemBlock(lines.join('\n')))
  },
}

// /exit command

const exitCommand: Command = {
  name: 'exit',
  aliases: ['quit'],
  description: 'Exit Coral',
  execute(_args, ctx)
  {
    ctx.exitApp()
  },
}

export const runtimeCommands = {
  status: statusCommand,
  mcp: mcpCommand,
  skills: skillsCommand,
  model: modelCommand,
  permissions: permissionsCommand,
  verify: verifyCommand,
  think: thinkCommand,
  theme: themeCommand,
  keybindings: keybindingsCommand,
  telemetry: telemetryCommand,
  exit: exitCommand,
} satisfies Record<string, Command>
