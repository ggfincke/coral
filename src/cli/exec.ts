// src/cli/exec.ts
// run one deterministic headless Agent turn and emit machine-readable evidence

import { randomUUID } from 'node:crypto'
import { access, constants, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import { dirname, resolve } from 'node:path'
import {
  type CliOptions,
  type ExecPermissionProfile,
  type ExecOutputFormat,
} from './args.js'
import { onClosedOutput } from './closed-output.js'
import { Agent } from '../agent/agent.js'
import type { AgentInferenceClient, TokenUsage } from '../agent/agent.js'
import {
  INTERRUPTED_REPLY_PLACEHOLDER,
  SURFACE_MAX_ITERATIONS,
  type AgentRunOutcome,
} from '../agent/contracts.js'
import { resolveMcpConfig } from '../config/mcp.js'
import {
  coralConfigIssues,
  resolvePermissions,
  type ToolPermissions,
} from '../config/permissions.js'
import { normalizeOllamaHost } from '../ollama/host.js'
import { parseModelRef } from '../providers/model-ref.js'
import { discoverSkills, loadUserInstructions } from '../skills/discover.js'
import { allTools, subagentTools } from '../tools/registry.js'
import type { Tool } from '../tools/tool.js'
import type { ThinkingMode } from '../types/inference.js'
import { toErrorMessage } from '../utils/errors.js'
import { agentsHomePath } from '../utils/agents-home.js'
import { resolveUserFile, writeUserJsonFile } from '../utils/json.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'

export type ExecStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'iteration_limited'
  | 'doom_loop_stopped'

export interface CoralExecOptions
{
  prompt: string
  think?: ThinkingMode
  cwd: string
  model: string
  host: string
  permissionProfile: ExecPermissionProfile
  outputFormat: ExecOutputFormat
  resultFile?: string
  mcp: boolean
}

export interface CoralExecResult
{
  version: 1
  run_id: string
  status: ExecStatus
  model: string
  response: string
  usage: {
    prompt_tokens: number
    completion_tokens: number
    prompt_eval_duration_ns: number
    eval_duration_ns: number
  }
  error?: string
}

export interface HeadlessProfile
{
  tools: readonly Tool[]
  permissions: ToolPermissions
}

export interface CoralExecDependencies
{
  inferenceClient?: AgentInferenceClient
  createRunId?: () => string
  writeStdout?: (text: string) => void
  writeStderr?: (text: string) => void
  // whether each stream is a terminal; defaults to the process streams
  stdoutIsTTY?: boolean
  stderrIsTTY?: boolean
}

const WORKSPACE_WRITE_TOOL_NAMES = new Set([
  ...subagentTools.map((tool) => tool.name),
  'write_file',
  'edit_file',
  'bash',
])

const MAX_PROMPT_BYTES = 1_048_576

export function resolveHeadlessProfile(
  profile: ExecPermissionProfile
): HeadlessProfile
{
  const tools =
    profile === 'none'
      ? []
      : profile === 'read-only'
        ? subagentTools
        : allTools.filter((tool) => WORKSPACE_WRITE_TOOL_NAMES.has(tool.name))
  const permissions = Object.fromEntries(
    tools.map((tool) => [tool.name, 'always_allow'] as const)
  ) as ToolPermissions
  return { tools, permissions }
}

// configured always_deny still wins over the profile's forced allow map
function resolveHeadlessPermissions(
  profile: HeadlessProfile,
  cwd: string,
  mcp: boolean
): ToolPermissions
{
  const permissions = { ...profile.permissions }
  for (const [name, policy] of Object.entries(resolvePermissions(cwd)))
  {
    if (mcp && name.startsWith('mcp__')) permissions[name] = policy
    else if (policy === 'always_deny' && Object.hasOwn(permissions, name))
      permissions[name] = policy
  }
  return permissions
}

// read the Agent's settled outcome; an abort always reports cancelled
function execStatus(
  outcome: AgentRunOutcome | undefined,
  runError: Error | undefined,
  aborted: boolean
): ExecStatus
{
  if (aborted) return 'cancelled'
  if (runError || !outcome || outcome.status === 'failed') return 'failed'
  switch (outcome.status)
  {
    case 'completed':
      return 'completed'
    case 'iteration_limit':
      return 'iteration_limited'
    case 'doom_loop_stopped':
      return 'doom_loop_stopped'
    case 'cancelled':
    case 'stopped':
      return 'cancelled'
  }
}

// say why a run that raised no error still ended early
function stopReason(
  status: ExecStatus,
  doomLoopMessage: string | undefined
): string | undefined
{
  if (status === 'doom_loop_stopped')
    return `stopped by the doom-loop guard: ${doomLoopMessage ?? 'repeated tool calls'}`
  if (status === 'iteration_limited')
    return `stopped at the limit of ${SURFACE_MAX_ITERATIONS} model rounds; the task may be unfinished`
  return undefined
}

function latestAssistantResponse(
  agent: Agent,
  cancelled: boolean
): string | undefined
{
  return agent
    .getMessages()
    .findLast(
      (message) =>
        message.role === 'assistant' &&
        (!cancelled || message.content !== INTERRUPTED_REPLY_PLACEHOLDER)
    )?.content
}

function usageResult(agent: Agent): CoralExecResult['usage']
{
  const usage = agent.getTokenUsage()
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    prompt_eval_duration_ns: usage.promptEvalDurationNs,
    eval_duration_ns: usage.evalDurationNs,
  }
}

// model and server text bound for a terminal drops control sequences, while
// pipes keep the raw bytes
function terminalText(text: string, isTTY: boolean): string
{
  return isTTY ? sanitizeUntrustedText(text) : text
}

function emitResult(
  result: CoralExecResult,
  format: ExecOutputFormat,
  writeStdout: (text: string) => void,
  stdoutIsTTY: boolean
): void
{
  if (format === 'stream-json')
  {
    writeStdout(`${JSON.stringify({ type: 'result', ...result })}\n`)
  }
  else if (format === 'json')
  {
    writeStdout(`${JSON.stringify(result)}\n`)
  }
  else if (result.response)
  {
    writeStdout(`${terminalText(result.response, stdoutIsTTY)}\n`)
  }
}

export async function runCoralExec(
  options: CoralExecOptions,
  dependencies: CoralExecDependencies = {},
  signal?: AbortSignal
): Promise<CoralExecResult>
{
  const writeStdout =
    dependencies.writeStdout ?? ((text: string) => process.stdout.write(text))
  const writeStderr =
    dependencies.writeStderr ?? ((text: string) => process.stderr.write(text))
  const stdoutIsTTY = dependencies.stdoutIsTTY ?? process.stdout.isTTY === true
  const stderrIsTTY = dependencies.stderrIsTTY ?? process.stderr.isTTY === true
  const emit = (event: Record<string, unknown>): void =>
  {
    if (options.outputFormat === 'stream-json')
    {
      writeStdout(`${JSON.stringify(event)}\n`)
    }
  }
  const runId = dependencies.createRunId?.() ?? randomUUID()
  const profile = resolveHeadlessProfile(options.permissionProfile)
  const mcp = options.mcp && options.permissionProfile !== 'none'
  const permissions = resolveHeadlessPermissions(profile, options.cwd, mcp)
  for (const issue of coralConfigIssues(options.cwd))
    writeStderr(`${terminalText(issue, stderrIsTTY)}\n`)
  const agentsHome = agentsHomePath()
  const skills = discoverSkills({ cwd: options.cwd, agentsHome })
  const agent = new Agent(options.model, options.host, options.cwd, {
    tools: profile.tools,
    permissions,
    maxIterations: SURFACE_MAX_ITERATIONS,
    mcpMode: mcp ? 'ask' : 'off',
    mcpConfig: mcp ? resolveMcpConfig() : { servers: [], issues: [] },
    verifyEdits: false,
    interactive: false,
    think: options.think ?? true,
    skills,
    userInstructions: loadUserInstructions(agentsHome),
    ...(dependencies.inferenceClient
      ? { inferenceClient: dependencies.inferenceClient }
      : {}),
  })
  let streamedResponse = ''
  let answered = false
  let runError: Error | undefined
  let outcome: AgentRunOutcome | undefined
  let doomLoopMessage: string | undefined

  try
  {
    emit({ type: 'init', run_id: runId, model: options.model })
    if (
      typeof options.think === 'string' &&
      parseModelRef(options.model).provider !== 'ollama'
    )
      throw new Error('--thinking requires an Ollama model')
    outcome = await agent.run(
      options.prompt,
      {
        onToken(token)
        {
          streamedResponse += token
          emit({ type: 'assistant_delta', text: token, run_id: runId })
        },
        onThinking(thinking)
        {
          emit({ type: 'thinking_delta', text: thinking, run_id: runId })
        },
        onToolCall(name, args, callId)
        {
          emit({
            type: 'tool_call',
            name,
            args,
            call_id: callId,
            run_id: runId,
          })
        },
        onToolResult(name, output, error, callId, diff)
        {
          emit({
            type: 'tool_result',
            name,
            output,
            error,
            call_id: callId,
            diff,
            run_id: runId,
          })
        },
        async onToolApproval(name, args)
        {
          emit({ type: 'approval_rejected', name, args, run_id: runId })
          return false
        },
        onMcpNotice(notices)
        {
          for (const message of notices)
          {
            emit({ type: 'mcp_warning', message, run_id: runId })
            if (options.outputFormat !== 'stream-json')
            {
              writeStderr(`Warning: ${terminalText(message, stderrIsTTY)}\n`)
            }
          }
        },
        onInstructionNotice(message)
        {
          writeStderr(`Warning: ${message}\n`)
        },
        async onMcpLaunchApproval(request)
        {
          emit({
            type: 'mcp_launch_rejected',
            alias: request.alias,
            run_id: runId,
          })
          return false
        },
        async onDoomLoop(message)
        {
          doomLoopMessage = message
          emit({ type: 'doom_loop_stopped', message, run_id: runId })
          return false
        },
        onUsage(usage: TokenUsage)
        {
          emit({ type: 'usage', usage, run_id: runId })
        },
        onAnswer()
        {
          answered = true
        },
        onDone()
        {
          emit({ type: 'done', run_id: runId })
        },
        onError(error)
        {
          runError = error
          emit({ type: 'error', error: error.message, run_id: runId })
        },
      },
      signal
    )
  }
  catch (error)
  {
    runError = error instanceof Error ? error : new Error(String(error))
    emit({ type: 'error', error: runError.message, run_id: runId })
  }
  finally
  {
    try
    {
      await agent.dispose()
    }
    catch (error)
    {
      runError ??= error instanceof Error ? error : new Error(String(error))
    }
  }

  const status = execStatus(outcome, runError, signal?.aborted === true)
  const finalResponse =
    latestAssistantResponse(agent, status === 'cancelled') ?? streamedResponse
  const error = runError?.message ?? stopReason(status, doomLoopMessage)
  let result: CoralExecResult = {
    version: 1,
    run_id: runId,
    status,
    model: options.model,
    response: finalResponse.trim(),
    usage: usageResult(agent),
    ...(error ? { error } : {}),
  }
  if (options.resultFile)
  {
    try
    {
      writeUserJsonFile(options.resultFile, result)
    }
    catch (error)
    {
      const writeError = `failed to write result file: ${toErrorMessage(error)}`
      result = {
        ...result,
        status: 'failed',
        error: result.error ? `${result.error}; ${writeError}` : writeError,
      }
    }
  }
  emitResult(result, options.outputFormat, writeStdout, stdoutIsTTY)
  if (result.error) writeStderr(`${terminalText(result.error, stderrIsTTY)}\n`)
  else if (result.status === 'completed' && !answered)
  {
    writeStderr('Warning: the model ended its turn without an answer\n')
  }
  return result
}

// bound bytes as they arrive and detach every listener on completion or cancellation
export function readPromptStream(
  stream: Readable,
  signal?: AbortSignal
): Promise<string>
{
  return new Promise((resolveText, reject) =>
  {
    const chunks: Buffer[] = []
    let bytes = 0
    const cleanup = () =>
    {
      stream.pause()
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    const onError = (error: unknown) =>
    {
      cleanup()
      reject(error)
    }
    const onAbort = () => onError(new Error('Prompt input cancelled'))
    const onEnd = () =>
    {
      cleanup()
      resolveText(Buffer.concat(chunks).toString('utf8'))
    }
    const onData = (chunk: Buffer | string) =>
    {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.byteLength
      if (bytes > MAX_PROMPT_BYTES)
      {
        onError(new Error(`prompt exceeds ${MAX_PROMPT_BYTES} bytes`))
        return
      }
      chunks.push(buffer)
    }
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

async function resolveExecPrompt(
  prompt: string | undefined,
  promptFile: string | undefined,
  signal: AbortSignal
): Promise<string>
{
  if (prompt !== undefined && promptFile !== undefined)
    throw new Error(
      'provide either a prompt argument or --prompt-file, not both'
    )
  let value = prompt
  if (promptFile)
  {
    if (promptFile === '-' && process.stdin.isTTY)
      throw new Error('--prompt-file - requires piped stdin')
    // a blocked read of a named pipe cannot be cancelled, but stdin can
    if (promptFile !== '-' && !(await stat(resolve(promptFile))).isFile())
      throw new Error(
        `not a regular file: ${promptFile}; pipe the prompt into --prompt-file - instead`
      )
    const stream =
      promptFile === '-' ? process.stdin : createReadStream(resolve(promptFile))
    try
    {
      value = await readPromptStream(stream, signal)
    }
    finally
    {
      if (stream !== process.stdin) stream.destroy()
    }
  }
  if (!value?.trim()) throw new Error('a nonempty prompt is required')
  if (Buffer.byteLength(value) > MAX_PROMPT_BYTES)
    throw new Error(`prompt exceeds ${MAX_PROMPT_BYTES} bytes`)
  return value
}

// find a target the final write cannot replace before a turn is spent on it
async function checkResultFile(path: string): Promise<void>
{
  await access(dirname(resolveUserFile(path)), constants.W_OK | constants.X_OK)
}

// what a shell reports for a command each of these ended; SIGPIPE stands for a
// reader that closed stdout, since node ignores the signal itself
const STOP_EXIT_CODES = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGPIPE: 141,
  SIGTERM: 143,
} as const

type StopCause = keyof typeof STOP_EXIT_CODES

const STOP_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

interface ExecStop
{
  signal: AbortSignal
  exitCode(): number | undefined
  release(): void
}

// abort the run on the first signal or closed stdout. repeats are ignored until
// release, so a second Ctrl+C cannot skip the bounded cleanup & the result
function watchForStop(): ExecStop
{
  const controller = new AbortController()
  let cause: StopCause | undefined
  const stop = (next: StopCause) =>
  {
    // a closing terminal can fail a write just before its SIGHUP lands
    if (!cause || cause === 'SIGPIPE') cause = next
    controller.abort(next)
  }
  const handlers = STOP_SIGNALS.map(
    (signal) => [signal, () => stop(signal)] as const
  )
  for (const [signal, listener] of handlers) process.on(signal, listener)
  // stay for the last writes, since the process ends after them
  onClosedOutput([process.stdout], () => stop('SIGPIPE'))
  onClosedOutput([process.stderr], () =>
  {})
  return {
    signal: controller.signal,
    exitCode: () => cause && STOP_EXIT_CODES[cause],
    release()
    {
      for (const [signal, listener] of handlers) process.off(signal, listener)
    },
  }
}

// a closed reader shows only once the pending writes have been tried
function flushStdout(): Promise<void>
{
  return new Promise((done) => process.stdout.write('', () => done()))
}

export async function runExecCli(opts: CliOptions): Promise<number>
{
  const stop = watchForStop()
  let code: number
  try
  {
    code = await execute(opts, stop.signal)
  }
  finally
  {
    // from here a signal ends the process, even if a reader never drains it
    stop.release()
  }
  await flushStdout()
  return stop.exitCode() ?? code
}

// run the turn & return the exit code of a run nothing stopped
async function execute(opts: CliOptions, signal: AbortSignal): Promise<number>
{
  const resultFile = opts.resultFile ? resolve(opts.resultFile) : undefined
  let started = false
  let resultFileError: string | undefined

  try
  {
    const cwd = resolve(opts.cwd ?? process.cwd())
    if (!(await stat(cwd)).isDirectory())
      throw new Error(`not a directory: ${cwd}`)
    const model = opts.model?.trim()
    if (!model) throw new Error('model must be nonempty; use -m <model>')
    const host = normalizeOllamaHost(opts.host)
    const prompt = await resolveExecPrompt(opts.prompt, opts.promptFile, signal)
    if (resultFile)
      await checkResultFile(resultFile).catch((error: unknown) =>
      {
        resultFileError = `failed to write result file: ${toErrorMessage(error)}`
        throw new Error(resultFileError)
      })
    signal.throwIfAborted()
    started = true
    const result = await runCoralExec(
      {
        prompt,
        cwd,
        model,
        host,
        think: opts.thinking ?? opts.think,
        permissionProfile: opts.permissionProfile,
        outputFormat: opts.outputFormat,
        resultFile,
        mcp: opts.mcp,
      },
      {},
      signal
    )
    return result.status === 'completed' ? 0 : 1
  }
  catch (error)
  {
    let result: CoralExecResult = {
      version: 1,
      run_id: randomUUID(),
      status: signal.aborted ? 'cancelled' : 'failed',
      model: opts.model ?? '',
      response: '',
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        prompt_eval_duration_ns: 0,
        eval_duration_ns: 0,
      },
      error: toErrorMessage(error),
    }
    if (resultFile && !resultFileError)
    {
      try
      {
        writeUserJsonFile(resultFile, result)
      }
      catch (writeError)
      {
        resultFileError = `failed to write result file: ${toErrorMessage(writeError)}`
        result = { ...result, error: `${result.error}; ${resultFileError}` }
      }
    }
    emitResult(
      result,
      opts.outputFormat,
      (text) => process.stdout.write(text),
      process.stdout.isTTY === true
    )
    process.stderr.write(
      `${terminalText(result.error ?? '', process.stderr.isTTY === true)}\n`
    )
    return started || resultFileError ? 1 : 2
  }
}
