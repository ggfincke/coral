// src/mcp/types.ts
// status and approval contracts for MCP

import type {
  McpConfigIssue,
  McpConfigResolution,
  McpServerConfig,
} from '../config/mcp.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import type { McpLaunchDescriptor } from './trust.js'

export type McpMode = 'off' | 'ask' | 'yolo'
export type ActiveMcpMode = Exclude<McpMode, 'off'>

export type McpServerState =
  | 'blocked'
  | 'configured'
  | 'failed'
  | 'needs_trust'
  | 'ready'
  | 'rejected'
  | 'stopped'

export interface McpServerStatus
{
  alias: string
  state: McpServerState
  configuredTools: string[]
  yoloTools: string[]
  availableTools: string[]
  executable?: string
  launchCwd: string
  env?: Record<string, string>
  passEnv: string[]
  message?: string
  stderr?: string
}

export interface McpStatus
{
  mode: McpMode
  configIssues: McpConfigIssue[]
  servers: McpServerStatus[]
}

export interface McpLaunchApprovalRequest extends McpLaunchDescriptor
{
  fingerprint: string
}

// pre-launch status shared by config-only views and the live manager
export function configuredServerStatus(
  server: McpServerConfig,
  mode: McpMode
): McpServerStatus
{
  const unavailable =
    mode === 'off'
      ? 'MCP is disabled for this Agent'
      : mode === 'yolo' && server.yoloTools.length === 0
        ? 'no tools are enabled for yolo mode'
        : undefined
  return {
    alias: server.alias,
    state: unavailable ? 'blocked' : 'configured',
    configuredTools: [...server.enabledTools],
    yoloTools: [...server.yoloTools],
    availableTools: [],
    launchCwd: server.launchCwd,
    ...(server.env && Object.keys(server.env).length > 0
      ? { env: { ...server.env } }
      : {}),
    passEnv: [...server.passEnv],
    message: unavailable,
  }
}

// observational status straight from config — no SDK load, no process spawn
export function configuredMcpStatus(
  config: McpConfigResolution,
  mode: McpMode
): McpStatus
{
  return {
    mode,
    configIssues: config.issues.map((issue) => ({ ...issue })),
    servers: config.servers.map((server) =>
      configuredServerStatus(server, mode)
    ),
  }
}

// concise warnings for config issues, inactive servers, or server advisories
export function summarizeMcpNotices(status: McpStatus): string[]
{
  if (status.mode === 'off') return []
  const notices: string[] = []
  for (const issue of status.configIssues)
  {
    const prefix = issue.server
      ? `${sanitizeUntrustedText(issue.server)}: `
      : ''
    notices.push(
      `MCP config issue: ${prefix}${sanitizeUntrustedText(issue.message)}`
    )
  }
  for (const server of status.servers)
  {
    if (server.state === 'ready' && server.message)
    {
      notices.push(`MCP server "${server.alias}": ${server.message}`)
    }
    else if (
      server.state === 'failed' ||
      server.state === 'blocked' ||
      server.state === 'needs_trust' ||
      server.state === 'rejected' ||
      server.state === 'stopped'
    )
    {
      const detail = server.message ? `: ${server.message}` : ''
      notices.push(`MCP server "${server.alias}" is ${server.state}${detail}`)
    }
  }
  return notices
}
