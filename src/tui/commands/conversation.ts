// src/tui/commands/conversation.ts
// conversation-history, export, view-mode, and task-list commands

import { resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
import type { CompactionResult } from '../../agent/agent.js'
import { copyToClipboard, type ClipboardTarget } from '../../utils/clipboard.js'
import { toErrorMessage } from '../../utils/errors.js'
import { expandHome } from '../../utils/expand-home.js'
import { pluralize } from '../../utils/pluralize.js'
import { style } from '../theme.js'
import { buildSessionMarkdown } from '../shell/export-markdown.js'
import { lastAssistantText, lastCodeBlock } from '../shell/copy.js'
import type { Command, CommandContext } from './contracts.js'
import {
  formatManualCompactionResult,
  formatTodoList,
  formatUndoResult,
} from './conversation-output.js'
import { committedSaveWarning, systemBlock } from './output.js'

// /clear command

const clearCommand: Command = {
  name: 'clear',
  aliases: ['reset'],
  description: 'Clear conversation history & transcript',
  execute(_args, ctx)
  {
    if (ctx.signal?.aborted) return
    const cleared = ctx.agent.clearHistory()
    ctx.clearSession()
    ctx.pushOutput(
      systemBlock(
        `Conversation cleared (${pluralize(cleared, 'message')} removed)`
      )
    )
  },
}

// /compact command

const compactCommand: Command = {
  name: 'compact',
  description: 'Compact conversation history to free context space',
  async execute(_args, ctx)
  {
    const msgCount = ctx.agent.getMessageCount()
    if (msgCount < 4)
    {
      ctx.pushOutput(systemBlock('Conversation too short to compact'))
      return
    }

    ctx.pushOutput(systemBlock('Compacting conversation...'))

    let result: CompactionResult | null
    try
    {
      result = await ctx.agent.forceCompact(ctx.signal)
    }
    catch (error)
    {
      ctx.pushTerminalOutput(
        systemBlock(
          ctx.signal?.aborted
            ? 'Compaction interrupted'
            : `Compaction failed: ${toErrorMessage(error)}`
        )
      )
      return
    }

    if (!result)
    {
      if (ctx.signal?.aborted)
      {
        ctx.pushTerminalOutput(systemBlock('Compaction interrupted'))
        return
      }
      ctx.pushOutput(
        systemBlock('Compaction skipped — not enough context to summarize')
      )
      return
    }

    ctx.rebuildTranscript()
    const saved = ctx.saveCurrentSession()
    const warning = committedSaveWarning(saved, 'Compaction completed')
    ctx.pushTerminalOutput(
      systemBlock(formatManualCompactionResult(result)),
      ...(warning ? [warning] : [])
    )
  },
}

// undo and redo commands

// an interrupted replay names itself; what follows the abort reason stays,
// since a failed rollback leaves files half replayed
function pushReplayFailure(
  ctx: CommandContext,
  label: 'Undo' | 'Redo',
  message: string
): void
{
  if (!ctx.signal?.aborted)
  {
    ctx.pushOutput(systemBlock(message))
    return
  }
  const reason = toErrorMessage(ctx.signal.reason)
  const rest = message.startsWith(reason)
    ? message.slice(reason.length)
    : `: ${message}`
  ctx.pushTerminalOutput(systemBlock(`${label} interrupted${rest}`))
}

const undoCommand: Command = {
  name: 'undo',
  description:
    'Undo the last turn & revert captured file edits (session snapshots under ~/.coral/sessions/ can duplicate file contents incl. secrets — treat like the workspace)',
  async execute(_args, ctx)
  {
    if (ctx.signal?.aborted) return
    const result = await ctx.agent.undoLastTurn(ctx.signal)
    if (!result.ok)
    {
      pushReplayFailure(ctx, 'Undo', result.message)
      return
    }

    ctx.rebuildTranscript()
    const saved = ctx.saveCurrentSession()
    const warning = committedSaveWarning(saved, 'Undo completed')
    ctx.pushTerminalOutput(
      systemBlock(formatUndoResult(result)),
      ...(warning ? [warning] : [])
    )
  },
}

const redoCommand: Command = {
  name: 'redo',
  description: 'Redo the last undone turn & reapply captured edits',
  async execute(_args, ctx)
  {
    if (ctx.signal?.aborted) return
    const result = await ctx.agent.redoLastTurn(ctx.signal)
    if (!result.ok)
    {
      pushReplayFailure(ctx, 'Redo', result.message)
      return
    }

    ctx.rebuildTranscript()
    const saved = ctx.saveCurrentSession()
    const warning = committedSaveWarning(saved, 'Redo completed')
    ctx.pushTerminalOutput(
      systemBlock(formatUndoResult(result)),
      ...(warning ? [warning] : [])
    )
  },
}

// name only what is known to hold the text
const COPY_TARGETS: Record<ClipboardTarget, string> = {
  clipboard: 'clipboard',
  tmux: 'the tmux buffer; it reaches the clipboard only if your terminal allows it',
  terminal:
    'the terminal; it reaches the clipboard only if your terminal allows it',
}

// /copy command

const copyCommand: Command = {
  name: 'copy',
  description:
    "Copy the last response (or its code block w/ 'code') to clipboard",
  async execute(args, ctx)
  {
    const arg = args.trim().toLowerCase()
    if (arg && arg !== 'code')
    {
      ctx.pushOutput(
        systemBlock(
          `Unknown option: "${arg}"\nUsage: ${style('user')('/copy')}, ${style('user')('/copy code')}`
        )
      )
      return
    }

    const text = lastAssistantText(ctx.agent.getMessages())
    if (!text)
    {
      ctx.pushOutput(systemBlock('Nothing to copy — no response yet'))
      return
    }

    let payload = text
    let label = 'response'

    if (arg === 'code')
    {
      const block = lastCodeBlock(text)
      if (!block)
      {
        ctx.pushOutput(systemBlock('No code block in the last response'))
        return
      }
      payload = block
      label = 'code block'
    }

    const result = await copyToClipboard(payload, ctx.signal)
    if (!result.ok)
    {
      ctx.pushOutput(systemBlock(`Failed to copy: ${result.error}`))
      return
    }

    const lineCount = payload.split('\n').length
    const detail = pluralize(lineCount, 'line')
    ctx.pushOutput(
      systemBlock(
        `Copied last ${label} to ${COPY_TARGETS[result.target]} (${detail} · ${result.via})`
      )
    )
  },
}

// /export command

const exportCommand: Command = {
  name: 'export',
  description:
    'Export Markdown: [file | --file "path.md"] [--tools] [--thinking]',
  async execute(args, ctx)
  {
    const tokens = args.match(/"[^"\n]*"|'[^'\n]*'|[^\s"']+/g) ?? []
    if (tokens.join('').replace(/\s/g, '') !== args.replace(/\s/g, ''))
    {
      ctx.pushOutput(
        systemBlock(
          'Invalid export quoting. Use /export --file "path with spaces.md".'
        )
      )
      return
    }
    let asFile = false
    let destination: string | undefined
    let includeTools = false
    let includeThinking = false
    for (let index = 0; index < tokens.length; index++)
    {
      const option = tokens[index]!.toLowerCase()
      if (option === 'tools' || option === '--tools') includeTools = true
      else if (option === '--thinking') includeThinking = true
      else if (option === 'file' && !asFile) asFile = true
      else if (
        option === '--file' &&
        !asFile &&
        tokens[index + 1] &&
        !tokens[index + 1]!.startsWith('--')
      )
      {
        asFile = true
        const path = tokens[++index]!
        destination =
          path.startsWith('"') || path.startsWith("'")
            ? path.slice(1, -1)
            : path
        if (!destination.trim())
        {
          ctx.pushOutput(systemBlock('Export destination must be nonempty.'))
          return
        }
      }
      else
      {
        ctx.pushOutput(
          systemBlock(
            'Usage: /export [file | --file "path.md"] [--tools | tools] [--thinking]'
          )
        )
        return
      }
    }

    const markdown = buildSessionMarkdown(
      {
        sessionId: ctx.sessionLabelId,
        title: ctx.sessionTitle,
        model: ctx.activeModel,
        cwd: ctx.getCwd(),
        messages: ctx.agent.getMessages(),
        undo: ctx.agent.getUndoStack(),
      },
      { includeTools, includeThinking }
    )

    if (!asFile)
    {
      const result = await copyToClipboard(markdown, ctx.signal)
      if (!result.ok)
      {
        ctx.pushOutput(
          systemBlock(
            `Failed to copy export: ${result.error} — try /export file`
          )
        )
        return
      }
      ctx.pushOutput(
        systemBlock(
          `Exported ${markdown.length} chars of Markdown to ${COPY_TARGETS[result.target]} (tools ${includeTools ? 'included' : 'omitted'} · ${result.via})`
        )
      )
      return
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = resolve(
      ctx.getCwd(),
      destination ? expandHome(destination) : `coral-export-${stamp}.md`
    )
    try
    {
      // an export can hold secrets from tool output, so only the user reads it
      writeFileSync(path, markdown, {
        encoding: 'utf-8',
        flag: 'wx',
        mode: 0o600,
      })
    }
    catch (error)
    {
      ctx.pushOutput(
        systemBlock(`Failed to write export file: ${(error as Error).message}`)
      )
      return
    }
    ctx.pushOutput(systemBlock(`Exported Markdown to ${path}`))
  },
}

// /raw command

const rawCommand: Command = {
  name: 'raw',
  description:
    'Toggle plain-text scrollback for terminal-native selection (/raw off returns to styled view)',
  execute(args, ctx)
  {
    const arg = args.trim().toLowerCase()
    if (arg && arg !== 'on' && arg !== 'off')
    {
      ctx.pushOutput(
        systemBlock(
          `Unknown option: "${arg}"\nUsage: ${style('user')('/raw')}, ${style('user')('/raw on')}, ${style('user')('/raw off')}`
        )
      )
      return
    }

    const enabled = ctx.setRawMode(
      arg === 'off' ? false : arg === 'on' ? true : undefined
    )
    ctx.pushOutput(
      systemBlock(
        enabled
          ? 'Raw mode on — transcript dumped as plain text; select & copy freely'
          : 'Raw mode off — styled transcript restored'
      )
    )
  },
}

// /vim command

const vimCommand: Command = {
  name: 'vim',
  description: 'Toggle vi modal editing in the composer (/vim on|off)',
  execute(args, ctx)
  {
    const arg = args.trim().toLowerCase()
    if (arg && arg !== 'on' && arg !== 'off')
    {
      ctx.pushOutput(
        systemBlock(
          `Unknown option: "${arg}"\nUsage: ${style('user')('/vim')}, ${style('user')('/vim on')}, ${style('user')('/vim off')}`
        )
      )
      return
    }

    const enabled =
      arg === 'on' ? true : arg === 'off' ? false : !ctx.isVimMode()
    // the mode still applies when prefs.json cannot be written, like /theme
    let unsaved = ''
    try
    {
      ctx.setVimMode(enabled)
    }
    catch (error)
    {
      unsaved = ` (applied, but not saved to prefs: ${toErrorMessage(error)})`
    }
    ctx.pushOutput(
      systemBlock(
        `Vi mode ${enabled ? 'on — esc for NORMAL, i to insert' : 'off'}${unsaved}`
      )
    )
  },
}

// /todo command

const todoCommand: Command = {
  name: 'todo',
  description: 'Show the task list, or clear it w/ /todo clear',
  execute(args, ctx)
  {
    const arg = args.trim().toLowerCase()

    if (arg === 'clear')
    {
      if (ctx.signal?.aborted) return
      ctx.agent.clearTodos()
      // flush the cleared list to disk so resume doesn't bring it back
      const saved = ctx.saveCurrentSession()
      const warning = committedSaveWarning(saved, 'Task list cleared')
      ctx.pushTerminalOutput(
        systemBlock('Task list cleared'),
        ...(warning ? [warning] : [])
      )
      return
    }

    if (arg)
    {
      ctx.pushOutput(
        systemBlock(
          `Unknown option: "${arg}"\n` +
            `Usage: ${style('user')('/todo')} or ${style('user')('/todo clear')}`
        )
      )
      return
    }

    const todos = ctx.agent.getTodos()
    if (todos.length === 0)
    {
      ctx.pushOutput(systemBlock('No tasks yet'))
      return
    }

    ctx.pushOutput(systemBlock(formatTodoList(todos)))
  },
}

export const conversationCommands = {
  clear: clearCommand,
  compact: compactCommand,
  undo: undoCommand,
  redo: redoCommand,
  copy: copyCommand,
  export: exportCommand,
  raw: rawCommand,
  vim: vimCommand,
  todo: todoCommand,
} satisfies Record<string, Command>
