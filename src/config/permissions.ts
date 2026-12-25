// src/config/permissions.ts
// per-tool permission policy resolution

import { isPlainObject } from '../utils/guards.js'
import { ollamaConfigIssues } from './context.js'
import {
  builtInToolRegistrations,
  UNKNOWN_TOOL_DEFAULT_POLICY,
  type DefaultToolPolicy,
} from '../tools/catalog.js'
import { normalizeToolName } from '../utils/tool-name.js'
import {
  assertCoralConfigReadable,
  isSameCoralConfigFile,
  loadProjectConfig,
  loadUserConfig,
  scalarConfigIssues,
} from './project-config.js'
import { toolsConfigIssues } from './tools.js'

export type PermissionPolicy = DefaultToolPolicy

export type ToolPermissions = Record<string, PermissionPolicy>

function permissionRecord(
  entries: Iterable<readonly [string, PermissionPolicy]> = []
): ToolPermissions
{
  const result = Object.create(null) as ToolPermissions
  for (const [name, policy] of entries) result[name] = policy
  return result
}

const DEFAULT_TOOL_POLICIES: ToolPermissions = Object.freeze(
  permissionRecord(
    builtInToolRegistrations.map((registration) => [
      registration.name,
      registration.defaultPolicy,
    ])
  )
)

function mergePermissions(
  ...sources: readonly ToolPermissions[]
): ToolPermissions
{
  const result = permissionRecord()
  for (const source of sources)
  {
    for (const [name, policy] of Object.entries(source))
    {
      result[name] = policy
    }
  }
  return result
}

// return a fresh copy so callers can merge local overrides safely
export function defaultToolPermissions(): ToolPermissions
{
  return mergePermissions(DEFAULT_TOOL_POLICIES)
}

function isValidPolicy(value: unknown): value is PermissionPolicy
{
  return (
    value === 'always_allow' ||
    value === 'require_approval' ||
    value === 'always_deny'
  )
}

// keep only valid policy entries from untrusted config
function sanitizePermissions(raw: unknown): ToolPermissions
{
  if (!isPlainObject(raw))
  {
    return permissionRecord()
  }

  const result = permissionRecord()

  for (const [key, value] of Object.entries(raw))
  {
    if (isValidPolicy(value))
    {
      result[key] = value
    }
  }

  return result
}

function stricterPolicy(
  current: PermissionPolicy,
  project: PermissionPolicy
): PermissionPolicy
{
  const rank: Record<PermissionPolicy, number> = {
    always_allow: 0,
    require_approval: 1,
    always_deny: 2,
  }

  return rank[project] > rank[current] ? project : current
}

function applyProjectPermissions(
  base: ToolPermissions,
  project: ToolPermissions
): ToolPermissions
{
  const result = mergePermissions(base)

  for (const [toolName, policy] of Object.entries(project))
  {
    result[toolName] = stricterPolicy(
      result[toolName] ?? UNKNOWN_TOOL_DEFAULT_POLICY,
      policy
    )
  }

  return result
}

// combine built-in, user, and project policies while keeping project policy stricter
export function resolvePermissions(cwd: string): ToolPermissions
{
  assertCoralConfigReadable(cwd)
  const userConfig = loadUserConfig()
  const projectConfig = loadProjectConfig(cwd)

  const userPerms = sanitizePermissions(userConfig.permissions)
  const projectPerms = sanitizePermissions(projectConfig.permissions)

  return applyProjectPermissions(
    mergePermissions(defaultToolPermissions(), userPerms),
    projectPerms
  )
}

// rules that have no effect: an unknown policy word, or a built-in tool name
// spelled another way; names nobody knows can belong to an MCP server
export function permissionIssues(cwd: string): string[]
{
  const builtIns = new Map(
    builtInToolRegistrations.map(({ name }) => [normalizeToolName(name), name])
  )
  const sources: Array<readonly [string, unknown]> = [
    ['~/.coral.json', loadUserConfig().permissions],
    ...(isSameCoralConfigFile(cwd)
      ? []
      : [['.coral.json', loadProjectConfig(cwd).permissions] as const]),
  ]
  return sources.flatMap(([file, raw]) =>
  {
    if (raw === undefined) return []
    if (!isPlainObject(raw)) return [`${file}: permissions must be an object`]
    return Object.entries(raw).flatMap(([name, value]) =>
    {
      const known = builtIns.get(normalizeToolName(name))
      const valid = isValidPolicy(value)
      if (known && known !== name)
      {
        return valid
          ? [`${file}: permissions.${name} is ignored, use ${known}`]
          : [
              `${file}: permissions.${name} is ignored, use ${known} with always_allow, require_approval or always_deny`,
            ]
      }
      return valid
        ? []
        : [
            `${file}: permissions.${name} is ignored, use always_allow, require_approval or always_deny`,
          ]
    })
  })
}

// report non-fatal config mistakes across permissions, tools, and scalar fields
export function coralConfigIssues(cwd: string): string[]
{
  return [
    ...permissionIssues(cwd),
    ...toolsConfigIssues(cwd),
    ...scalarConfigIssues(cwd),
    ...ollamaConfigIssues(),
  ]
}

// resolve one tool policy and fail closed for unknown tools
export function getToolPolicy(
  permissions: ToolPermissions,
  toolName: string
): PermissionPolicy
{
  if (!Object.hasOwn(permissions, toolName))
  {
    return UNKNOWN_TOOL_DEFAULT_POLICY
  }
  const policy = permissions[toolName]
  return isValidPolicy(policy) ? policy : UNKNOWN_TOOL_DEFAULT_POLICY
}
