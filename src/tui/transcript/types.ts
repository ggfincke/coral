// src/tui/transcript/types.ts
// neutral transcript output block contracts

import type { ToolCallPresentation } from '../../tools/tool.js'

export interface UserBlock
{
  type: 'user'
  content: string
}

export interface AssistantBlock
{
  type: 'assistant'
  content: string
}

export interface ThinkingBlock
{
  type: 'thinking'
  content: string
}

// emitted when a tool call starts
export interface ToolCallBlock
{
  type: 'tool_call'
  toolName: string
  args: Record<string, unknown>
  // pairs a result w/ its call; starts over each tool round
  callId?: number
  status?: 'success' | 'error' | 'recorded'
  duration?: number
  // preserve the event-time display snapshot across catalog refreshes
  display?: ToolCallPresentation
}

export interface ToolResultBlock
{
  type: 'tool_result'
  toolName: string
  // id of the call that produced this output
  callId?: number
  content: string
  isError?: boolean
}

export interface DiffBlock
{
  type: 'diff'
  // unset when no call made the diff, such as /diff output
  callId?: number
  unified: string
}

export interface ErrorBlock
{
  type: 'error'
  content: string
}

export interface SystemBlock
{
  type: 'system'
  content: string
}

export type OutputBlock =
  | UserBlock
  | AssistantBlock
  | ThinkingBlock
  | ToolCallBlock
  | ToolResultBlock
  | DiffBlock
  | ErrorBlock
  | SystemBlock
