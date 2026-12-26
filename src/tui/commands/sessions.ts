// src/tui/commands/sessions.ts
// saved-session lifecycle commands

import { resolveResumeSession } from '../../session/resume.js'
import { listSessions } from '../../session/store.js'
import { pluralize } from '../../utils/pluralize.js'
import { sanitizeUntrustedLine } from '../../utils/untrusted-text.js'
import { style } from '../theme.js'
import type { Command } from './contracts.js'
import {
  formatTuiResumeResolution,
  formatTuiSessionList,
} from './session-output.js'
import { systemBlock } from './output.js'

// /sessions command

const sessionsCommand: Command = {
  name: 'sessions',
  aliases: ['ls'],
  description: 'List recent saved sessions',
  async execute(args, ctx)
  {
    const count = args ? parseInt(args, 10) : 10
    const limit = Number.isFinite(count) && count > 0 ? count : 10
    const sessions = (await listSessions({ signal: ctx.signal })).slice(
      0,
      limit
    )

    ctx.pushOutput(
      systemBlock(formatTuiSessionList(sessions, ctx.sessionLabelId))
    )
  },
}

// /resume command

// bare /resume is intercepted by App to open the interactive picker; an id
// argument keeps the direct prefix-resolution path below
const resumeCommand: Command = {
  name: 'resume',
  description: 'Resume a saved session (bare opens picker)',
  async execute(args, ctx)
  {
    // an empty id would resolve to the newest session from any workspace, so
    // a bare call that slipped past the picker intercept stops here
    const requestedId = args.trim()
    if (!requestedId)
    {
      ctx.pushOutput(
        systemBlock(
          `Usage: ${style('user')('/resume')} for the session picker, or ${style('user')('/resume <id>')}`
        )
      )
      return
    }

    const target = await resolveResumeSession({
      signal: ctx.signal,
      requestedId,
      currentSessionId: ctx.sessionLabelId,
      allowPrefix: true,
      requireExistingCwd: true,
    })
    ctx.signal?.throwIfAborted()

    if (target.type !== 'target')
    {
      ctx.pushOutput(systemBlock(formatTuiResumeResolution(target)))
      return
    }

    const saved = ctx.saveCurrentSession()
    if (saved.status === 'error' || saved.status === 'stale')
    {
      ctx.pushTerminalOutput(
        systemBlock('Current session could not be saved; resume was canceled.')
      )
      return
    }

    if (ctx.resumeSession(target.session.id))
    {
      ctx.pushOutput(systemBlock(formatTuiResumeResolution(target)))
      return
    }

    ctx.pushOutput(systemBlock(`Failed to load session: ${target.session.id}`))
  },
}

// /rename command

const renameCommand: Command = {
  name: 'rename',
  description: 'Rename the current session',
  execute(args, ctx)
  {
    if (ctx.signal?.aborted) return
    if (!ctx.sessionLabelId)
    {
      ctx.pushOutput(
        systemBlock('No active session to rename. Send a message first.')
      )
      return
    }

    if (!args.trim())
    {
      const title =
        (ctx.sessionTitle ? sanitizeUntrustedLine(ctx.sessionTitle) : '') ||
        '(unknown)'
      ctx.pushOutput(
        systemBlock(
          `Current session: ${style('user')(ctx.sessionLabelId)}\n` +
            `Title: ${title}\n\n` +
            `Usage: ${style('user')('/rename <new title>')}`
        )
      )
      return
    }

    const title = sanitizeUntrustedLine(args)
    if (!title)
    {
      ctx.pushOutput(
        systemBlock(
          `Session title cannot be empty.\nUsage: ${style('user')('/rename <new title>')}`
        )
      )
      return
    }

    const ok = ctx.renameCurrentSession(title)

    if (ok)
    {
      ctx.pushOutput(systemBlock(`Session renamed to: ${title}`))
    }
    else
    {
      ctx.pushOutput(systemBlock('Failed to rename session.'))
    }
  },
}

// /new command

const newCommand: Command = {
  name: 'new',
  description: 'Save current session & start a new conversation',
  execute(_args, ctx)
  {
    if (ctx.signal?.aborted) return
    const saved = ctx.saveCurrentSession()
    if (ctx.signal?.aborted) return
    if (saved.status === 'error' || saved.status === 'stale')
    {
      ctx.pushTerminalOutput(
        systemBlock(
          'Current session could not be saved; the new conversation was not started.'
        )
      )
      return
    }

    const cleared = ctx.agent.clearHistory()
    ctx.clearSession()

    const parts: string[] = []
    if (saved.status === 'saved')
    {
      parts.push(`Session ${saved.id} saved`)
    }
    parts.push(
      `New conversation started (${pluralize(cleared, 'message')} cleared)`
    )

    ctx.pushOutput(systemBlock(parts.join(' · ')))
  },
}

export const sessionCommands = {
  sessions: sessionsCommand,
  resume: resumeCommand,
  rename: renameCommand,
  new: newCommand,
} satisfies Record<string, Command>
