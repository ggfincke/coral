// src/mcp/manager.ts
// trusted stdio MCP client management

import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  AudioContentSchema,
  EmbeddedResourceSchema,
  ImageContentSchema,
  PaginatedResultSchema,
  ResourceLinkSchema,
  ResultSchema,
  TextContentSchema,
  ToolSchema,
  type Tool as McpSdkTool,
} from '@modelcontextprotocol/sdk/types.js'
import type { McpConfigResolution, McpServerConfig } from '../config/mcp.js'
import { getToolPolicy, type ToolPermissions } from '../config/permissions.js'
import type { JsonSchema } from '../types/inference.js'
import {
  estimateToolDefinitionTokens,
  type Tool,
  type ToolResult,
} from '../tools/tool.js'
import { isAbortError, raceAbort } from '../utils/abort.js'
import { ellipsize, trimLeadingLowSurrogate } from '../utils/ellipsize.js'
import { toErrorMessage } from '../utils/errors.js'
import { isPlainObject } from '../utils/guards.js'
import { normalizeToolName } from '../utils/tool-name.js'
import {
  formatMcpStatusMessage,
  resolveMcpExecutable,
  resolveMcpLaunchEnvironment,
} from './launch.js'
import { prepareDiagnosticRedactor } from './output.js'
import {
  fingerprintMcpLaunch,
  isMcpLaunchTrusted,
  trustMcpLaunch,
  type McpLaunchDescriptor,
} from './trust.js'
import {
  configuredServerStatus,
  type ActiveMcpMode,
  type McpLaunchApprovalRequest,
  type McpServerStatus,
  type McpStatus,
} from './types.js'
import { CoralStdioClientTransport } from './stdio-transport.js'
import {
  createMcpSchemaCompilers,
  createMcpTool,
  permissiveSdkValidator,
  type McpResultBridge,
  type McpSchemaCompilers,
} from './tool-adapter.js'

const require = createRequire(import.meta.url)
const { version: coralVersion } = require('../../package.json') as {
  version: string
}

const MAX_DISCOVERY_PAGES = 16
const MAX_DISCOVERED_TOOLS = 512
const MAX_SCHEMA_CHARS = 25_000
const MAX_TOTAL_SCHEMA_CHARS = 100_000
const MAX_STDERR_CHARS = 4_000
// one tool's reason, so a long one cannot push the next tool out of the status
const MAX_SKIP_REASON_CHARS = 300
const MAX_CONCURRENT_STARTUPS = 2
// keeps the SDK's own call limit behind the one this manager enforces
const SDK_TIMEOUT_MARGIN_MS = 60_000

export interface McpInitializeOptions
{
  maxToolNameLength?: number
  signal?: AbortSignal
  onLaunchApproval?: (request: McpLaunchApprovalRequest) => Promise<boolean>
}

interface McpManagerOptions
{
  // pin one config-derived snapshot per session
  config: McpConfigResolution
  mode: ActiveMcpMode
  permissions: ToolPermissions
  baseTools: readonly Tool[]
  maxDynamicToolTokens: number
}

interface McpSession
{
  client: Client
  transport: CoralStdioClientTransport
  status: McpServerStatus
  active: boolean
  secretValues: string[]
}

interface ConnectedServer
{
  client: Client
  transport: CoralStdioClientTransport
  tools: McpSdkTool[]
  invalidTools: Map<string, string>
}

interface LaunchCandidate
{
  server: McpServerConfig
  status: McpServerStatus
  executable: string
  environment: Record<string, string>
  allowedTools: string[]
  advisories: string[]
  secretValues: string[]
}

interface McpCall
{
  name: string
  args: Record<string, unknown>
  timeout: number
  bridgeResult: McpResultBridge
  signal?: AbortSignal
}

interface StartupResult
{
  candidate: LaunchCandidate
  connected?: ConnectedServer
  error?: unknown
}

function cloneStatus(status: McpServerStatus): McpServerStatus
{
  return {
    ...status,
    configuredTools: [...status.configuredTools],
    yoloTools: [...status.yoloTools],
    availableTools: [...status.availableTools],
    ...(status.env ? { env: { ...status.env } } : {}),
    passEnv: [...status.passEnv],
  }
}

interface ZodIssueLike
{
  path: ReadonlyArray<PropertyKey>
  message: string
}

function formatSchemaIssues(error: {
  issues: ReadonlyArray<ZodIssueLike>
}): string
{
  if (error.issues.length === 0) return 'invalid structure'
  return error.issues
    .map((issue) =>
    {
      const path = issue.path
        .map((part, index) =>
          typeof part === 'number'
            ? `[${part}]`
            : index === 0
              ? String(part)
              : `.${String(part)}`
        )
        .join('')
      return path ? `${path}: ${issue.message}` : issue.message
    })
    .join(', ')
}

const KNOWN_CONTENT_SCHEMAS = {
  text: TextContentSchema,
  image: ImageContentSchema,
  audio: AudioContentSchema,
  resource: EmbeddedResourceSchema,
  resource_link: ResourceLinkSchema,
} as const

// keep strict checks on the five known MCP content types while letting unknown
// future block types reach output formatting's placeholder
function parseCallToolResult(
  raw: Record<string, unknown>
): Record<string, unknown>
{
  if (raw.isError !== undefined && typeof raw.isError !== 'boolean')
  {
    throw new Error('MCP tool result has an invalid isError flag')
  }
  if (
    raw.structuredContent !== undefined &&
    !isPlainObject(raw.structuredContent)
  )
  {
    throw new Error('MCP tool result structuredContent must be an object')
  }
  if (raw.content !== undefined && !Array.isArray(raw.content))
  {
    throw new Error('MCP tool result content must be an array')
  }

  const content: unknown[] = []
  for (const [index, item] of (raw.content ?? []).entries())
  {
    if (!isPlainObject(item) || typeof item.type !== 'string' || !item.type)
    {
      throw new Error(
        `MCP tool result content[${index}] must be an object with a nonempty type`
      )
    }
    const schema = Object.hasOwn(KNOWN_CONTENT_SCHEMAS, item.type)
      ? KNOWN_CONTENT_SCHEMAS[item.type as keyof typeof KNOWN_CONTENT_SCHEMAS]
      : undefined
    if (!schema)
    {
      content.push(item)
      continue
    }
    const parsed = schema.safeParse(item)
    if (!parsed.success)
    {
      throw new Error(
        `invalid MCP ${item.type} content at content[${index}]: ${formatSchemaIssues(parsed.error)}`
      )
    }
    content.push(parsed.data)
  }

  return { ...raw, content }
}

// request raw tool pages so one malformed or duplicate unlisted tool never
// disables a server; validate only allowlisted tools & fail only their duplicates
async function discoverAllowedTools(
  client: Client,
  allowedTools: readonly string[],
  startupTimeoutMs: number,
  startupSignal: AbortSignal
): Promise<{ tools: McpSdkTool[]; invalidTools: Map<string, string> }>
{
  const allowedSet = new Set(allowedTools)
  const tools: McpSdkTool[] = []
  const invalidTools = new Map<string, string>()
  const seenAllowed = new Set<string>()
  const cursors = new Set<string>()
  let discoveredCount = 0
  let cursor: string | undefined

  for (let page = 0; page < MAX_DISCOVERY_PAGES; page++)
  {
    const result = await client.request(
      { method: 'tools/list', params: cursor ? { cursor } : undefined },
      PaginatedResultSchema,
      {
        signal: startupSignal,
        timeout: startupTimeoutMs,
        maxTotalTimeout: startupTimeoutMs,
      }
    )
    if (!Array.isArray(result.tools))
    {
      throw new Error('server returned an invalid tools/list response')
    }
    discoveredCount += result.tools.length
    if (discoveredCount > MAX_DISCOVERED_TOOLS)
    {
      throw new Error('server exposed too many tools')
    }

    for (const rawTool of result.tools)
    {
      const name =
        isPlainObject(rawTool) && typeof rawTool.name === 'string'
          ? rawTool.name
          : undefined
      if (!name || !allowedSet.has(name)) continue
      if (seenAllowed.has(name))
      {
        throw new Error(`server returned duplicate tool name: ${name}`)
      }
      seenAllowed.add(name)
      const parsed = ToolSchema.safeParse(rawTool)
      if (parsed.success) tools.push(parsed.data)
      else invalidTools.set(name, formatSchemaIssues(parsed.error))
    }

    if (allowedTools.every((name) => seenAllowed.has(name)))
    {
      return { tools, invalidTools }
    }
    cursor = result.nextCursor
    if (!cursor) return { tools, invalidTools }
    if (cursors.has(cursor))
    {
      throw new Error('server repeated a tool discovery cursor')
    }
    cursors.add(cursor)
  }

  throw new Error('tool discovery exceeded the page limit')
}

function canonicalToolName(alias: string, toolName: string): string
{
  return `mcp__${alias}__${toolName}`
}

function createStderrAppender(
  status: McpServerStatus,
  secretValues: readonly string[]
): (chunk: unknown) => void
{
  const decoder = new StringDecoder('utf8')
  const { longestSecret, redact } = prepareDiagnosticRedactor(secretValues)
  const retention = MAX_STDERR_CHARS + Math.max(longestSecret - 1, 0)
  let raw = ''

  return (chunk: unknown) =>
  {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    const text = decoder.write(bytes)
    raw = trimLeadingLowSurrogate(`${raw}${text}`.slice(-retention))
    status.stderr = trimLeadingLowSurrogate(
      redact(raw).slice(-MAX_STDERR_CHARS)
    ).trim()
  }
}

function schemaSize(schema: JsonSchema): number
{
  return JSON.stringify(schema).length
}

// * Own one fixed set of local MCP clients for an interactive Agent
export class McpManager
{
  private readonly config: McpConfigResolution
  private readonly mode: ActiveMcpMode
  private readonly permissions: ToolPermissions
  private readonly baseTools: readonly Tool[]
  private readonly maxDynamicToolTokens: number
  private readonly statuses: McpServerStatus[]
  private sessions: McpSession[] = []
  private tools: Tool[] = []
  private initializePromise?: Promise<Tool[]>
  private callQueue: Promise<void> = Promise.resolve()
  private readonly lifecycleAbort = new AbortController()
  // every server launched so far; disposal waits until each one is gone
  private readonly transports = new Set<CoralStdioClientTransport>()
  private disposePromise?: Promise<void>
  private closing = false

  constructor(options: McpManagerOptions)
  {
    this.config = options.config
    this.mode = options.mode
    this.permissions = options.permissions
    this.baseTools = options.baseTools
    this.maxDynamicToolTokens = options.maxDynamicToolTokens
    this.statuses = this.config.servers.map((server) =>
      configuredServerStatus(server, this.mode)
    )
  }

  getStatus(): McpStatus
  {
    return {
      mode: this.mode,
      configIssues: this.config.issues.map((issue) => ({ ...issue })),
      servers: this.statuses.map(cloneStatus),
    }
  }

  initialize(options: McpInitializeOptions = {}): Promise<Tool[]>
  {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.lifecycleAbort.signal])
      : this.lifecycleAbort.signal
    this.initializePromise ??= this.initializeServers({ ...options, signal })
    return this.initializePromise
  }

  private async initializeServers(
    options: McpInitializeOptions
  ): Promise<Tool[]>
  {
    const preflight = await this.preflightServers(options)
    if (preflight.aborted || options.signal?.aborted)
    {
      this.rollbackInitialization(preflight.candidates)
      return []
    }

    const results = await this.connectAuthorizedServers(
      preflight.candidates,
      options.signal
    )
    if (options.signal?.aborted)
    {
      this.rollbackInitialization(preflight.candidates, results)
      return []
    }

    // install in config order so collisions, budgets, and model-tool order stay deterministic
    const occupiedNormalizedNames = new Set(
      this.baseTools.map((tool) => normalizeToolName(tool.name))
    )
    const schemaBudget = { chars: 0 }
    const schemaCompilers = createMcpSchemaCompilers()
    let aborted = false
    for (const result of results)
    {
      const { candidate, connected, error } = result
      if (error || !connected)
      {
        // rollback below owns the final interrupted status
        if (isAbortError(error) || options.signal?.aborted)
        {
          aborted = true
          break
        }
        candidate.status.state = 'failed'
        candidate.status.message = formatMcpStatusMessage(
          error,
          candidate.secretValues
        )
        continue
      }

      try
      {
        this.installConnectedServer(
          candidate,
          connected,
          occupiedNormalizedNames,
          schemaBudget,
          schemaCompilers
        )
      }
      catch (installError)
      {
        void connected.transport.close()
        if (isAbortError(installError) || options.signal?.aborted)
        {
          aborted = true
          break
        }
        candidate.status.state = 'failed'
        candidate.status.message = formatMcpStatusMessage(
          installError,
          candidate.secretValues
        )
      }
    }

    if (aborted || options.signal?.aborted)
    {
      this.rollbackInitialization(preflight.candidates, results)
      return []
    }

    return [...this.tools]
  }

  private async preflightServers(options: McpInitializeOptions): Promise<{
    candidates: LaunchCandidate[]
    aborted: boolean
  }>
  {
    const candidates: LaunchCandidate[] = []
    for (const [index, server] of this.config.servers.entries())
    {
      if (options.signal?.aborted) return { candidates, aborted: true }
      const status = this.statuses[index]!
      const yoloTools = new Set(server.yoloTools)
      const modeTools =
        this.mode === 'ask'
          ? server.enabledTools
          : server.enabledTools.filter((name) => yoloTools.has(name))

      if (modeTools.length === 0)
      {
        status.state = 'blocked'
        status.message = 'no tools are enabled for yolo mode'
        continue
      }

      const permitted = modeTools.filter(
        (name) =>
          getToolPolicy(
            this.permissions,
            canonicalToolName(server.alias, name)
          ) !== 'always_deny'
      )

      if (permitted.length === 0)
      {
        status.state = 'blocked'
        status.message =
          this.mode === 'ask'
            ? 'all configured tools are denied by permission policy'
            : 'all yolo-enabled tools are denied by permission policy'
        continue
      }

      // filter the full name before launch and discovery budgets, keeping trust tied to config
      const advisories: string[] = []
      const limit = options.maxToolNameLength
      const allowedTools = permitted.filter((rawName) =>
      {
        const name = canonicalToolName(server.alias, rawName)
        if (limit === undefined || name.length <= limit) return true
        advisories.push(
          `tool name exceeds the model's ${limit}-character limit: ${name}`
        )
        return false
      })
      if (!allowedTools.length)
      {
        status.state = 'blocked'
        status.message = formatMcpStatusMessage(advisories.join('; '), [])
        continue
      }

      let secretValues: string[] = []
      try
      {
        const launch = resolveMcpLaunchEnvironment(server)
        if ('missingEnvironmentNames' in launch)
        {
          status.state = 'failed'
          status.message = `missing required environment variable(s): ${launch.missingEnvironmentNames.join(', ')}`
          continue
        }
        const { environment } = launch
        secretValues = launch.secretValues
        const executable = await resolveMcpExecutable(
          server.command,
          environment.PATH ?? ''
        )
        status.executable = executable
        const descriptor: McpLaunchDescriptor = {
          alias: server.alias,
          command: server.command,
          executable,
          args: server.args,
          launchCwd: server.launchCwd,
          ...(server.env && Object.keys(server.env).length > 0
            ? { env: { ...server.env } }
            : {}),
          passEnv: server.passEnv,
          enabledTools: server.enabledTools,
          yoloTools: server.yoloTools,
        }

        if (!isMcpLaunchTrusted(descriptor))
        {
          const onLaunchApproval =
            this.mode === 'ask' ? options.onLaunchApproval : undefined
          if (!onLaunchApproval)
          {
            status.state = 'needs_trust'
            status.message =
              this.mode === 'ask'
                ? 'launch approval required'
                : 'launch approval required; switch to ask and start a turn to review this launch'
            continue
          }
          // do not open an approval prompt after an abort
          if (options.signal?.aborted)
          {
            throw new DOMException('Aborted', 'AbortError')
          }

          const approved = await raceAbort(
            onLaunchApproval({
              ...descriptor,
              fingerprint: fingerprintMcpLaunch(descriptor),
            }),
            options.signal
          )
          if (!approved)
          {
            status.state = 'rejected'
            status.message = 'launch rejected'
            continue
          }
          trustMcpLaunch(descriptor)
        }

        candidates.push({
          server,
          status,
          executable,
          environment,
          allowedTools,
          advisories,
          secretValues,
        })
      }
      catch (error)
      {
        if (isAbortError(error) || options.signal?.aborted)
        {
          status.state = 'stopped'
          status.message = 'startup interrupted'
          return { candidates, aborted: true }
        }
        status.state = 'failed'
        status.message = formatMcpStatusMessage(error, secretValues)
      }
    }

    return { candidates, aborted: false }
  }

  private async connectAuthorizedServers(
    candidates: readonly LaunchCandidate[],
    signal?: AbortSignal
  ): Promise<StartupResult[]>
  {
    const results = new Array<StartupResult>(candidates.length)
    let next = 0
    const worker = async () =>
    {
      while (true)
      {
        const resultIndex = next++
        if (resultIndex >= candidates.length) return
        const candidate = candidates[resultIndex]!
        if (signal?.aborted)
        {
          results[resultIndex] = {
            candidate,
            error: new DOMException('Aborted', 'AbortError'),
          }
          continue
        }

        try
        {
          const connected = await this.connectServer(candidate, signal)
          results[resultIndex] = { candidate, connected }
        }
        catch (error)
        {
          results[resultIndex] = { candidate, error }
        }
      }
    }

    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_STARTUPS, candidates.length) },
      worker
    )
    await Promise.all(workers)
    return results
  }

  private installConnectedServer(
    candidate: LaunchCandidate,
    connected: ConnectedServer,
    occupiedNormalizedNames: Set<string>,
    schemaBudget: { chars: number },
    schemaCompilers: McpSchemaCompilers
  ): void
  {
    const { server, status, allowedTools, secretValues } = candidate
    if (connected.transport.pid === null)
    {
      status.state = 'failed'
      status.message = 'MCP server exited during startup'
      return
    }
    const discovered = new Map(connected.tools.map((tool) => [tool.name, tool]))
    const serverTools: Tool[] = []
    const advisories = candidate.advisories
    const skipReason = (error: unknown): string =>
      ellipsize(
        formatMcpStatusMessage(error, secretValues),
        MAX_SKIP_REASON_CHARS
      )
    // charged to the shared budget only once this server is installed
    const serverNames = new Set<string>()
    let serverSchemaChars = 0
    const session: McpSession = {
      client: connected.client,
      transport: connected.transport,
      status,
      active: true,
      secretValues,
    }

    for (const rawName of allowedTools)
    {
      const invalidReason = connected.invalidTools.get(rawName)
      if (invalidReason)
      {
        advisories.push(
          `invalid tool definition for ${rawName}: ${skipReason(invalidReason)}`
        )
        continue
      }
      const definition = discovered.get(rawName)
      if (!definition)
      {
        advisories.push(`configured tool not exposed by server: ${rawName}`)
        continue
      }
      if (definition.execution?.taskSupport === 'required')
      {
        advisories.push(`task-based MCP tools are unsupported: ${rawName}`)
        continue
      }

      const name = canonicalToolName(server.alias, rawName)
      const normalized = normalizeToolName(name)
      if (
        occupiedNormalizedNames.has(normalized) ||
        serverNames.has(normalized)
      )
      {
        advisories.push(`tool name collides after normalization: ${name}`)
        continue
      }

      const schema = definition.inputSchema as JsonSchema
      const outputSchema = definition.outputSchema as JsonSchema | undefined
      const chars =
        schemaSize(schema) + (outputSchema ? schemaSize(outputSchema) : 0)
      if (
        chars > MAX_SCHEMA_CHARS ||
        schemaBudget.chars + serverSchemaChars + chars > MAX_TOTAL_SCHEMA_CHARS
      )
      {
        advisories.push(`tool schema exceeds the MCP schema budget: ${rawName}`)
        continue
      }

      let tool: Tool
      try
      {
        tool = createMcpTool({
          name,
          displayLabel: `MCP · ${server.alias} · ${rawName}`,
          description: definition.description,
          inputSchema: schema,
          outputSchema,
          secretValues,
          schemaCompilers,
          unavailableReason: () => this.sessionUnavailableError(session),
          invoke: (args, signal, bridgeResult) =>
            this.callTool(session, {
              name: rawName,
              args,
              timeout: server.toolTimeoutMs,
              bridgeResult,
              signal,
            }),
        })
      }
      catch (error)
      {
        advisories.push(`invalid schema for ${rawName}: ${skipReason(error)}`)
        continue
      }

      const nextDynamicTools = [...this.tools, ...serverTools, tool]
      if (
        estimateToolDefinitionTokens(nextDynamicTools) >
        this.maxDynamicToolTokens
      )
      {
        advisories.push(
          `tool definition exceeds this session's context budget: ${rawName}`
        )
        continue
      }

      serverNames.add(normalized)
      serverSchemaChars += chars
      serverTools.push(tool)
    }

    if (advisories.length > 0)
    {
      status.message = formatMcpStatusMessage(
        advisories.join('; '),
        secretValues
      )
    }

    if (serverTools.length === 0)
    {
      void connected.transport.close()
      status.state = 'failed'
      status.message ??= 'server exposed no usable allowlisted tools'
      return
    }

    for (const name of serverNames) occupiedNormalizedNames.add(name)
    schemaBudget.chars += serverSchemaChars
    this.sessions.push(session)
    this.tools.push(...serverTools)
    status.state = 'ready'
    status.availableTools = serverTools.map((tool) => tool.name)
  }

  // servers exit in the background so an interrupted turn is not held
  private rollbackInitialization(
    candidates: readonly LaunchCandidate[] = [],
    results: readonly StartupResult[] = []
  ): void
  {
    for (const result of results) void result.connected?.transport.close()
    for (const candidate of candidates)
    {
      candidate.status.state = 'stopped'
      candidate.status.message = 'startup interrupted; restart Coral to retry'
    }
    for (const session of this.sessions)
    {
      session.active = false
    }
    this.sessions = []
    this.tools = []
  }

  // derive redaction from the caller's forwarded values for stderr and session output
  private async connectServer(
    candidate: LaunchCandidate,
    signal?: AbortSignal
  ): Promise<ConnectedServer>
  {
    const { server, executable, environment, status, secretValues } = candidate
    // a virtualenv's python finds its packages from the path it was started by,
    // so a configured path runs as written once it still leads to the approved
    // executable; the fingerprint does not cover where a PATH name was found
    const command = isAbsolute(server.command) ? server.command : executable
    if ((await realpath(command)) !== executable)
      throw new Error('the command changed after its launch was approved')
    const transport = new CoralStdioClientTransport({
      command,
      args: server.args,
      env: environment,
      cwd: server.launchCwd,
    })
    transport.stderr?.on('data', createStderrAppender(status, secretValues))

    const client = new Client(
      { name: 'coral', version: coralVersion },
      {
        capabilities: {},
        enforceStrictCapabilities: true,
        jsonSchemaValidator: permissiveSdkValidator,
      }
    )
    // a server that is already stopped or failed keeps the reason it has
    client.onerror = (error) =>
    {
      if (this.closing) return
      if (status.state !== 'configured' && status.state !== 'ready') return
      status.message = formatMcpStatusMessage(error, secretValues)
    }
    // startup paths set their own failure status; only a ready server is replaced here
    client.onclose = () =>
    {
      if (this.closing || status.state !== 'ready') return
      status.state = 'failed'
      status.availableTools = []
      status.message = transport.failure
        ? formatMcpStatusMessage(transport.failure, secretValues)
        : 'MCP server connection closed'
    }

    this.transports.add(transport)
    const deadline = AbortSignal.timeout(server.startupTimeoutMs)
    const startupSignal = signal
      ? AbortSignal.any([signal, deadline])
      : deadline
    const startup = async (): Promise<ConnectedServer> =>
    {
      await client.connect(transport, {
        signal: startupSignal,
        timeout: server.startupTimeoutMs,
        maxTotalTimeout: server.startupTimeoutMs,
      })
      const { tools, invalidTools } = await discoverAllowedTools(
        client,
        candidate.allowedTools,
        server.startupTimeoutMs,
        startupSignal
      )
      return { client, transport, tools, invalidTools }
    }

    try
    {
      return await raceAbort(startup(), startupSignal)
    }
    catch (error)
    {
      void transport.close()
      if (deadline.aborted && !signal?.aborted)
      {
        throw new Error(
          `startup timed out after ${server.startupTimeoutMs} ms; not retried until the model or the MCP mode changes`,
          { cause: error }
        )
      }
      throw error
    }
  }

  private enqueueCall<T>(call: () => Promise<T>): Promise<T>
  {
    const result = this.callQueue.then(call, call)
    this.callQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private sessionUnavailableError(session: McpSession): string | undefined
  {
    if (session.active && session.status.state === 'ready') return undefined
    const detail = session.status.message
      ? `: ${session.status.message}`
      : ' for this session'
    return `MCP server "${session.status.alias}" is unavailable${detail}. Do not retry calls to this server.`
  }

  private callTool(session: McpSession, call: McpCall): Promise<ToolResult>
  {
    return this.enqueueCall(async () =>
    {
      const unavailable = this.sessionUnavailableError(session)
      if (unavailable) return { output: '', error: unavailable }
      if (call.signal?.aborted)
      {
        this.stopSession(
          session,
          'tool call interrupted; server stopped for this session'
        )
        throw new DOMException('Aborted', 'AbortError')
      }
      return this.runCall(session, call)
    })
  }

  // a server can answer w/ the SDK's own timeout code, so only the timer here
  // and the caller's signal count as a reason to stop it
  private async runCall(
    session: McpSession,
    { name, args, timeout, bridgeResult, signal }: McpCall
  ): Promise<ToolResult>
  {
    const statusBeforeCall = session.status.message
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    const timeoutError = new Error(
      `MCP tool call timed out after ${timeout} ms`
    )
    const timer = setTimeout(() => controller.abort(timeoutError), timeout)
    try
    {
      const rawResult = await session.client.request(
        { method: 'tools/call', params: { name, arguments: args } },
        ResultSchema,
        {
          signal: controller.signal,
          timeout: timeout + SDK_TIMEOUT_MARGIN_MS,
          maxTotalTimeout: timeout + SDK_TIMEOUT_MARGIN_MS,
        }
      )
      return bridgeResult(parseCallToolResult(rawResult))
    }
    catch (error)
    {
      if (controller.signal.reason === timeoutError)
      {
        this.stopSession(
          session,
          'tool call timed out; server stopped for this session'
        )
        throw timeoutError
      }
      if (controller.signal.aborted)
      {
        this.stopSession(
          session,
          'tool call interrupted; server stopped for this session'
        )
        throw new DOMException('Aborted', 'AbortError')
      }
      const statusMessage = session.status.message
      const detail =
        statusMessage && statusMessage !== statusBeforeCall
          ? `${toErrorMessage(error)} (${statusMessage})`
          : error
      return {
        output: '',
        error: `MCP tool call failed: ${formatMcpStatusMessage(detail, session.secretValues)}`,
      }
    }
    finally
    {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  // the server exits in the background so the turn is not held; dispose joins it
  private stopSession(session: McpSession, message: string): void
  {
    if (!session.active) return
    session.active = false
    session.status.state = 'stopped'
    session.status.availableTools = []
    session.status.message = message
    void session.transport.close()
  }

  async dispose(): Promise<void>
  {
    this.disposePromise ??= this.disposeInternal()
    return this.disposePromise
  }

  private async disposeInternal(): Promise<void>
  {
    this.closing = true
    this.lifecycleAbort.abort()
    for (const session of this.sessions)
    {
      session.active = false
      session.status.availableTools = []
      if (session.status.state === 'ready')
      {
        session.status.state = 'stopped'
        session.status.message = 'server stopped for this session'
      }
    }
    // an aborted startup settles at once & launches nothing more
    await this.initializePromise?.catch(() => undefined)
    await Promise.allSettled(
      [...this.transports].map((transport) => transport.close())
    )
    this.transports.clear()
    this.sessions = []
    this.tools = []
  }
}
