// src/tui/commands/contracts.ts
// neutral slash-command contracts

import type { Agent } from '../../agent/agent.js'
import type { ToolGrantRecord } from '../../config/tool-grants.js'
import type { BuiltIndexer } from '../../retrieval/build.js'
import type { ThinkingMode } from '../../types/inference.js'
import type { CommandSummary } from '../prompt/completion.js'
import type {
  LifecycleChangeResult,
  SessionSaveResult,
} from '../session/interactive-runtime.js'
import type { OutputBlock } from '../transcript/types.js'

export interface CommandInfo extends CommandSummary
{
  aliases: string[]
}

// application capabilities available to every command
export interface CommandContext
{
  agent: Agent
  activeModel: string
  host: string
  yolo: boolean
  sessionLabelId: string | null
  sessionTitle?: string
  pushOutput: (...blocks: OutputBlock[]) => void
  pushTerminalOutput: (...blocks: OutputBlock[]) => void
  clearSession: () => void
  rebuildTranscript: () => void
  resetTokenUsage: () => void
  reopenModelPicker: () => void
  switchModel: (modelName: string) => Promise<LifecycleChangeResult>
  setThinking: (
    thinking: ThinkingMode | undefined
  ) => Promise<LifecycleChangeResult>
  getCwd: () => string
  signal?: AbortSignal
  buildIndexer?: (
    cwd: string,
    ollamaHost: string,
    signal?: AbortSignal
  ) => BuiltIndexer | Promise<BuiltIndexer>
  setYolo: (yolo: boolean) => Promise<void>
  exitApp: () => void
  resumeSession: (sessionId: string) => boolean
  saveCurrentSession: () => SessionSaveResult
  renameCurrentSession: (title: string) => boolean
  notifyThemeChanged: () => void
  // raw scrollback toggle; undefined flips it & returns the resulting state
  setRawMode: (enabled?: boolean) => boolean
  // persist & apply the modal-editing preference
  setVimMode: (enabled: boolean) => void
  // live modal-editing state for toggle commands
  isVimMode: () => boolean
  // mount-time effective chord -> action overrides for hints & /keybindings
  chordOverrides?: ReadonlyMap<string, string>
  manageQueue: (args: string) => Promise<void>
  // persistent per-workspace tool grants; revoke also drops the session grant
  toolGrants: {
    list: () => ToolGrantRecord[]
    revoke: (toolName: string) => boolean
    // every saved grant of the workspace & every session-only one
    revokeAll: () => { workspace: number; session: number }
  }
}

export interface Command
{
  name: string
  aliases?: string[]
  description: string
  execute: (args: string, ctx: CommandContext) => void | Promise<void>
}

// /help & palette headings, keyed by the first command of each group
export const COMMAND_SECTIONS: Record<string, string> = {
  help: 'Conversation',
  status: 'Runtime',
  undo: 'History and output',
  index: 'Project and sessions',
  telemetry: 'Diagnostics',
}

export interface ParsedCommand
{
  name: string
  args: string
}
