// src/tools/catalog.ts
// immutable active tools and trusted built-in security registration

import type { OllamaTool } from '../types/inference.js'
import { ellipsize } from '../utils/ellipsize.js'
import { cloneFrozenJson } from '../utils/json.js'
import {
  flattenUntrustedText,
  revealUntrustedText,
  stringifyForDisplay,
} from '../utils/untrusted-text.js'
import { normalizeToolName } from '../utils/tool-name.js'
import { validateToolArgs } from './validation.js'
import {
  estimateOllamaToolTokens,
  toolToOllamaFormat,
  type Tool,
  type ToolCallPresentation,
} from './tool.js'

export type DefaultToolPolicy =
  'always_allow' | 'require_approval' | 'always_deny'

// names the argument holding a workspace path: a single 'path' string, or a
// 'paths' array whose entries are each checked (git_add pathspecs)
export interface WorkspacePathRule
{
  argument: 'path' | 'paths'
  // an argument holding a git revision, which can name a path of its own
  revisionArgument?: 'ref'
}

export interface BuiltInToolRegistration
{
  name: string
  defaultPolicy: DefaultToolPolicy
  workspacePath?: WorkspacePathRule
}

export interface ToolCapabilityProfile
{
  name: string
  source: 'trusted' | 'dynamic'
  builtIn: boolean
  workspacePath: boolean
  subagentSafe: boolean
  parallelSafe: boolean
}

export const UNKNOWN_TOOL_DEFAULT_POLICY: DefaultToolPolicy = 'require_approval'
const MAX_PRESENTATION_LABEL_CHARS = 256
const MAX_PRESENTATION_SUMMARY_CHARS = 8_000
// approvals look for this mark & show the whole argument instead
export const PRESENTATION_SUMMARY_TRUNCATION =
  '… [tool argument summary truncated]'

// host-owned security metadata; dynamic tools never extend this registration
const REGISTRATIONS: BuiltInToolRegistration[] = [
  {
    name: 'read_file',
    defaultPolicy: 'always_allow',
    workspacePath: { argument: 'path' },
  },
  {
    name: 'write_file',
    defaultPolicy: 'require_approval',
    workspacePath: { argument: 'path' },
  },
  {
    name: 'edit_file',
    defaultPolicy: 'require_approval',
    workspacePath: { argument: 'path' },
  },
  {
    name: 'grep',
    defaultPolicy: 'always_allow',
    workspacePath: { argument: 'path' },
  },
  {
    name: 'glob',
    defaultPolicy: 'always_allow',
    workspacePath: { argument: 'path' },
  },
  {
    name: 'list_files',
    defaultPolicy: 'always_allow',
    workspacePath: { argument: 'path' },
  },
  { name: 'search_code', defaultPolicy: 'always_allow' },
  { name: 'skill', defaultPolicy: 'always_allow' },
  {
    name: 'code_intel',
    defaultPolicy: 'always_allow',
    workspacePath: { argument: 'path' },
  },
  { name: 'bash', defaultPolicy: 'require_approval' },
  { name: 'git_status', defaultPolicy: 'always_allow' },
  {
    name: 'git_diff',
    defaultPolicy: 'always_allow',
    workspacePath: { argument: 'path', revisionArgument: 'ref' },
  },
  {
    name: 'git_log',
    defaultPolicy: 'always_allow',
    workspacePath: { argument: 'path' },
  },
  {
    name: 'git_add',
    defaultPolicy: 'require_approval',
    workspacePath: { argument: 'paths' },
  },
  { name: 'git_commit', defaultPolicy: 'require_approval' },
  { name: 'git_switch', defaultPolicy: 'require_approval' },
  { name: 'git_push', defaultPolicy: 'require_approval' },
  { name: 'task', defaultPolicy: 'always_allow' },
  { name: 'todo_write', defaultPolicy: 'always_allow' },
]

export const builtInToolRegistrations: readonly BuiltInToolRegistration[] =
  Object.freeze(
    REGISTRATIONS.map((registration) =>
      Object.freeze({
        ...registration,
        workspacePath: registration.workspacePath
          ? Object.freeze({ ...registration.workspacePath })
          : undefined,
      })
    )
  )

const registrationByName = new Map(
  builtInToolRegistrations.map((registration) => [
    registration.name,
    registration,
  ])
)
const registrationByNormalizedName = new Map(
  builtInToolRegistrations.map((registration) => [
    normalizeToolName(registration.name),
    registration,
  ])
)

if (
  registrationByName.size !== builtInToolRegistrations.length ||
  registrationByNormalizedName.size !== builtInToolRegistrations.length
)
{
  throw new Error('Duplicate trusted built-in tool registration')
}

export function getBuiltInToolRegistration(
  name: string
): BuiltInToolRegistration | undefined
{
  return registrationByName.get(name)
}

// fail closed when the executable built-in view and security metadata drift
export function assertBuiltInToolsRegistered(tools: readonly Tool[]): void
{
  const names = tools.map((tool) => tool.name)
  const nameSet = new Set(names)
  const duplicateNames = names.filter(
    (name, index) => names.indexOf(name) !== index
  )
  const missingTools = builtInToolRegistrations
    .map((registration) => registration.name)
    .filter((name) => !nameSet.has(name))
  const unregisteredTools = [...nameSet].filter(
    (name) => !registrationByName.has(name)
  )

  if (
    duplicateNames.length === 0 &&
    missingTools.length === 0 &&
    unregisteredTools.length === 0
  )
  {
    return
  }

  const details = [
    duplicateNames.length > 0
      ? `duplicates: ${[...new Set(duplicateNames)].join(', ')}`
      : '',
    missingTools.length > 0 ? `missing: ${missingTools.join(', ')}` : '',
    unregisteredTools.length > 0
      ? `unregistered: ${unregisteredTools.join(', ')}`
      : '',
  ].filter(Boolean)

  throw new Error(`Built-in tool registration drift (${details.join('; ')})`)
}

function assertUniqueActiveNames(tools: readonly Tool[]): void
{
  const seen = new Set<string>()
  const seenNormalized = new Map<string, string>()
  for (const tool of tools)
  {
    if (seen.has(tool.name))
    {
      throw new Error(`Duplicate active tool name: ${tool.name}`)
    }
    seen.add(tool.name)

    const normalized = normalizeToolName(tool.name)
    if (seenNormalized.has(normalized))
    {
      const existing = seenNormalized.get(normalized)!
      throw new Error(
        `Active tool names collide after normalization: ${existing}, ${tool.name}`
      )
    }
    seenNormalized.set(normalized, tool.name)
  }
}

// snapshot declarative metadata so later source mutation cannot split views
function snapshotTool(tool: Tool): Tool
{
  const snapshot: Tool = {
    name: tool.name,
    description: tool.description,
    parameters: cloneFrozenJson(tool.parameters),
    execute: tool.execute,
  }
  if (tool.subagentSafe !== undefined)
  {
    snapshot.subagentSafe = tool.subagentSafe
  }
  if (tool.parallelSafe !== undefined)
  {
    snapshot.parallelSafe = tool.parallelSafe
  }
  if (tool.display) snapshot.display = Object.freeze({ ...tool.display })
  if (tool.validateArgs) snapshot.validateArgs = tool.validateArgs
  if (tool.unavailableReason)
    snapshot.unavailableReason = tool.unavailableReason
  return Object.freeze(snapshot)
}

// presentation text feeds approval prompts and tool headers, so hidden
// controls are shown escaped rather than deleted
function sanitizePresentationText(text: string, maxChars: number): string
{
  return ellipsize(flattenUntrustedText(text), maxChars)
}

function fallbackSummary(args: Record<string, unknown>): string
{
  return ellipsize(revealUntrustedText(stringifyForDisplay(args)).trim(), 60)
}

// a space or line break at either end can be part of a file name, so such text
// is quoted instead of trimmed
function quoteOuterWhitespace(text: string): string
{
  const trimmed = text.trim()
  if (trimmed === text) return text
  const start = text.indexOf(trimmed)
  const show = (edge: string): string =>
    edge.replaceAll('\r', '\\r').replaceAll('\n', '\\n').replaceAll('\t', '\\t')
  return `"${show(text.slice(0, start))}${trimmed}${show(text.slice(start + trimmed.length))}"`
}

// a shell skips line breaks around a command, & many commands end in one
export function presentCommand(command: string): string
{
  return quoteOuterWhitespace(
    revealUntrustedText(command).replace(/^\n+|\n+$/g, '')
  )
}

function sanitizePresentationSummary(toolName: string, text: string): string
{
  return ellipsize(
    toolName === 'bash'
      ? presentCommand(text)
      : quoteOuterWhitespace(revealUntrustedText(text)),
    MAX_PRESENTATION_SUMMARY_CHARS,
    PRESENTATION_SUMMARY_TRUNCATION
  )
}

export class ToolCatalog
{
  readonly tools: readonly Tool[]
  readonly names: readonly string[]
  readonly deniedNames: readonly string[]
  readonly ollamaTools: readonly OllamaTool[]
  readonly definitionTokens: number
  readonly trustedDefinitionTokens: number
  readonly subagentTools: readonly Tool[]
  private readonly toolsByName: ReadonlyMap<string, Tool>
  private readonly profilesByName: ReadonlyMap<string, ToolCapabilityProfile>

  constructor(options: {
    trustedTools: readonly Tool[]
    dynamicTools?: readonly Tool[]
    // omit always_deny tools from schemas, prompts, skills & token counts
    permissions?: Readonly<Record<string, DefaultToolPolicy>>
  })
  {
    const sourceDynamicTools = options.dynamicTools ?? []
    const impersonatedBuiltIn = sourceDynamicTools.find((tool) =>
      registrationByNormalizedName.has(normalizeToolName(tool.name))
    )
    if (impersonatedBuiltIn)
    {
      throw new Error(
        `Dynamic tool cannot claim built-in name: ${impersonatedBuiltIn.name}`
      )
    }

    const allTrustedTools = options.trustedTools.map(snapshotTool)
    const allDynamicTools = sourceDynamicTools.map(snapshotTool)
    assertUniqueActiveNames([...allTrustedTools, ...allDynamicTools])

    const permissions = options.permissions
    const isDenied = (name: string): boolean =>
      permissions !== undefined &&
      Object.hasOwn(permissions, name) &&
      permissions[name] === 'always_deny'
    const deniedNames = permissions
      ? Object.entries(permissions)
          .filter(([, policy]) => policy === 'always_deny')
          .map(([name]) => name)
      : []

    const trustedTools = allTrustedTools.filter((tool) => !isDenied(tool.name))
    const dynamicTools = allDynamicTools.filter((tool) => !isDenied(tool.name))

    const tools = [...trustedTools, ...dynamicTools]

    const trustedNames = new Set(trustedTools.map((tool) => tool.name))
    const profiles = tools.map((tool): ToolCapabilityProfile =>
    {
      const trusted = trustedNames.has(tool.name)
      const registration = trusted
        ? registrationByName.get(tool.name)
        : undefined
      return Object.freeze({
        name: tool.name,
        source: trusted ? 'trusted' : 'dynamic',
        builtIn: registration !== undefined,
        workspacePath: registration?.workspacePath !== undefined,
        // capability flags are authority only on Coral-hosted trusted tools
        subagentSafe: trusted && tool.subagentSafe === true,
        parallelSafe: trusted && tool.parallelSafe === true,
      })
    })

    const ollamaTools = tools.map((tool) =>
      cloneFrozenJson(toolToOllamaFormat(tool))
    )
    const trustedOllamaTools = trustedTools.map((tool) =>
      cloneFrozenJson(toolToOllamaFormat(tool))
    )
    this.tools = Object.freeze(tools)
    this.names = Object.freeze(tools.map((tool) => tool.name))
    this.deniedNames = Object.freeze(deniedNames)
    this.ollamaTools = Object.freeze(ollamaTools)
    this.definitionTokens = estimateOllamaToolTokens(ollamaTools)
    this.trustedDefinitionTokens = estimateOllamaToolTokens(trustedOllamaTools)
    this.subagentTools = Object.freeze(
      trustedTools.filter((tool) => tool.subagentSafe === true)
    )
    this.toolsByName = new Map(tools.map((tool) => [tool.name, tool]))
    this.profilesByName = new Map(
      profiles.map((profile) => [profile.name, profile])
    )
  }

  has(name: string): boolean
  {
    return this.toolsByName.has(name)
  }

  get(name: string): Tool | undefined
  {
    return this.toolsByName.get(name)
  }

  getProfile(name: string): ToolCapabilityProfile | undefined
  {
    return this.profilesByName.get(name)
  }

  presentationFor(
    name: string,
    args: Record<string, unknown> = {}
  ): ToolCallPresentation | undefined
  {
    const profile = this.getProfile(name)
    const tool = this.get(name)
    if (!profile || !tool) return undefined

    let customSummary: string | undefined
    try
    {
      const summarize = tool.display?.summarize
      if (summarize)
      {
        // describe the arguments the tool will run w/, not the ones it was sent
        const checked = validateToolArgs(tool, args)
        const value = summarize(
          cloneFrozenJson(checked.ok ? checked.args : args)
        )
        if (typeof value === 'string') customSummary = value
      }
    }
    catch
    {
      // keep the fail-safe serialized summary when custom display code fails
    }

    const displayLabel = sanitizePresentationText(
      tool.display?.label ?? '',
      MAX_PRESENTATION_LABEL_CHARS
    )
    const nameLabel = sanitizePresentationText(
      name,
      MAX_PRESENTATION_LABEL_CHARS
    )

    return Object.freeze({
      label: displayLabel || nameLabel || 'tool',
      summary:
        customSummary !== undefined
          ? sanitizePresentationSummary(name, customSummary)
          : fallbackSummary(args),
      mcp: profile.source === 'dynamic',
    })
  }
}
