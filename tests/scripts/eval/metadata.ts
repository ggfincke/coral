// tests/scripts/eval/metadata.ts
// record what an eval run depended on, w/o naming the user or the machine

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cpus, homedir, hostname, tmpdir, totalmem, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ModelConfigurationError } from '../../../src/agent/agent.js'
import { resolveContextConfig } from '../../../src/config/context.js'
import {
  resolveToolsConfig,
  type ToolsConfig,
} from '../../../src/config/tools.js'
import { OllamaClient } from '../../../src/ollama/client.js'
import { modelLookupKey } from '../../../src/ollama/model-name.js'
import { parseModelRef } from '../../../src/providers/model-ref.js'
import { resolveRetrievalConfig } from '../../../src/retrieval/config.js'
import { allTools } from '../../../src/tools/registry.js'
import type { Tool } from '../../../src/tools/tool.js'
import type {
  Model,
  ModelInfo,
  ThinkingMode,
} from '../../../src/types/inference.js'
import { execFileCommand } from '../../../src/utils/process.js'
import { escapeRegExp } from './grade.js'
import type {
  EvalSettings,
  EvalTask,
  Hardware,
  RunMetadata,
  TaskSet,
} from './types.js'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

// a change to any of these can change a verdict
const SHARED_SOURCES = ['grade.ts', 'check-runner.ts', 'harness.ts']
const TASK_SET_SOURCES: Record<TaskSet, string[]> = {
  smoke: [...SHARED_SOURCES, 'tasks.ts', 'long-context-fixture.ts'],
  hard: [
    ...SHARED_SOURCES,
    'hard-tasks.ts',
    'hard-checks.ts',
    'check-child.ts',
  ],
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const LOCAL_GIT_WRITE_TOOLS = new Set([
  'git_add',
  'git_commit',
  'git_switch',
  'git_push',
])

function isLocalServer(host: string): boolean
{
  return LOOPBACK_HOSTS.has(new URL(host).hostname)
}

// replace a whole name in any letter case, but not inside a longer word
function redactName(text: string, name: string, label: string): string
{
  const pattern = `(?<![a-z0-9])${escapeRegExp(name)}(?![a-z0-9])`
  return text.replace(new RegExp(pattern, 'gi'), label)
}

// error text can quote a home path, the account, the machine, or the server.
// a machine also goes by the first part of its hostname
export function redact(text: string, host: string): string
{
  const machine = hostname()
  const names = [
    [machine, '<hostname>'],
    [machine.split('.')[0]!, '<hostname>'],
    [userInfo().username, '<user>'],
    ...(isLocalServer(host) ? [] : [[new URL(host).hostname, '<server>']]),
  ]
  return names.reduce(
    (safe, [name, label]) => redactName(safe, name!, label!),
    text.replaceAll(homedir(), '~')
  )
}

function git(...args: string[]): Buffer
{
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

// hash the tracked changes plus untracked code. other untracked files, such as
// a report saved into the checkout, do not change what runs
function workingDiff(): string | null
{
  const diff = git('diff', '--binary', '--no-ext-diff', '--no-color', 'HEAD')
  const untracked = git(
    ...['ls-files', '--others', '--exclude-standard', '-z'],
    ...['--', 'src', 'tests']
  )
  if (diff.length === 0 && untracked.length === 0) return null
  const hash = createHash('sha256').update(diff)
  for (const path of untracked.toString().split('\0').filter(Boolean))
  {
    hash.update(`\0${path}\0`).update(readFileSync(join(REPO_ROOT, path)))
  }
  return hash.digest('hex')
}

function taskSetHash(set: TaskSet): string
{
  const hash = createHash('sha256')
  for (const name of TASK_SET_SOURCES[set])
  {
    hash.update(readFileSync(new URL(name, import.meta.url)))
  }
  return hash.digest('hex')
}

async function readHardware(): Promise<Hardware>
{
  const smi = await execFileCommand('nvidia-smi', [
    '--query-gpu=name,memory.total',
    '--format=csv,noheader',
  ])
  return {
    cpu: cpus()[0]?.model.trim() ?? 'unknown',
    gpus: smi.ok ? smi.stdout.trim().split('\n') : [],
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  }
}

async function readOllamaVersion(host: string): Promise<string>
{
  const response = await fetch(`${host}/api/version`)
  const { version } = (await response.json()) as { version?: unknown }
  if (typeof version !== 'string')
  {
    throw new Error('the Ollama server did not report its version')
  }
  return version
}

function embeddingModelListed(models: readonly Model[], cwd: string): boolean
{
  const key = modelLookupKey(resolveRetrievalConfig(cwd).embeddingModel)
  return models.some((candidate) =>
    [candidate.name, candidate.model].some(
      (name) => typeof name === 'string' && modelLookupKey(name) === key
    )
  )
}

// mirror the Agent's per-run tool filtering so compare catches search_code or
// config drift; code_intel also depends on each task's workspace
function offeredToolNames(
  baseTools: readonly Tool[],
  models: string[],
  installed: readonly Model[],
  toolsConfig: ToolsConfig,
  cwd: string
): string[]
{
  const local = models.some(
    (model) => parseModelRef(model).provider === 'ollama'
  )
  const hasEmbedder = embeddingModelListed(installed, cwd)
  return baseTools
    .filter((tool) => !toolsConfig.disabled.includes(tool.name))
    .filter((tool) => tool.name !== 'skill')
    .filter((tool) =>
    {
      if (!local) return true
      if (tool.name === 'task') return toolsConfig.localTask
      if (LOCAL_GIT_WRITE_TOOLS.has(tool.name)) return toolsConfig.localGitWrite
      if (tool.name === 'search_code') return hasEmbedder
      return true
    })
    .map((tool) => tool.name)
}

// a tag can be re-pulled between runs, so the digest is the model's identity
function readDigests(models: string[], installed: readonly Model[]): string[]
{
  return models.map((model) =>
  {
    if (parseModelRef(model).provider !== 'ollama') return 'hosted'
    const key = modelLookupKey(model)
    const match = installed.find(({ name }) => modelLookupKey(name) === key)
    if (!match?.digest) throw new Error(`${model} is not installed in Ollama`)
    return match.digest
  })
}

export interface CollectMetadataDependencies
{
  listModels?: () => Promise<Model[]>
  showModel?: (model: string) => Promise<Pick<ModelInfo, 'thinkingValues'>>
  readOllamaVersion?: () => Promise<string>
  readHardware?: () => Promise<Hardware>
}

// hosted evals keep low/medium/high working, while xhigh stays local-only
function rejectHostedXhigh(
  models: readonly string[],
  think: ThinkingMode
): void
{
  if (think !== 'xhigh') return
  const hosted = models.find(
    (model) => parseModelRef(model).provider !== 'ollama'
  )
  if (hosted !== undefined)
  {
    throw new ModelConfigurationError(
      `${hosted} does not support --think xhigh in eval; hosted models accept low, medium, high, or boolean thinking`
    )
  }
}

// validate named local thinking levels against Ollama /api/show metadata before
// any repetition runs; booleans stay allowed & hosted low/medium/high keep working
export async function validateEvalThinking(
  models: readonly string[],
  think: ThinkingMode,
  showModel: (model: string) => Promise<Pick<ModelInfo, 'thinkingValues'>>
): Promise<void>
{
  if (typeof think === 'boolean') return
  rejectHostedXhigh(models, think)
  for (const model of models)
  {
    if (parseModelRef(model).provider !== 'ollama') continue
    const info = await showModel(model)
    const values = info.thinkingValues ?? []
    if (!values.includes(think))
    {
      const detail =
        values.length > 0
          ? `Ollama metadata reports: ${values.join(', ')}`
          : 'Ollama metadata reports no thinking levels'
      throw new ModelConfigurationError(
        `${model} does not support --think ${think} (${detail})`
      )
    }
  }
}

// throws when a fact is unreadable or thinking is unsupported, before any
// model time is spent
export async function collectMetadata(
  models: string[],
  tasks: EvalTask[],
  settings: EvalSettings,
  baseTools: readonly Tool[] = allTools,
  dependencies: CollectMetadataDependencies = {}
): Promise<{ metadata: RunMetadata; digests: string[] }>
{
  const { host, ...rest } = settings
  const local = isLocalServer(host)
  const { set } = tasks[0]!
  rejectHostedXhigh(models, settings.think)
  const client =
    !dependencies.listModels ||
    (typeof settings.think === 'string' && !dependencies.showModel)
      ? new OllamaClient(host)
      : undefined
  const installed = dependencies.listModels
    ? await dependencies.listModels()
    : await client!.listModels()
  const digests = readDigests(models, installed)
  await validateEvalThinking(
    models,
    settings.think,
    dependencies.showModel ?? ((model) => client!.showModel(model))
  )
  // eval workspaces hold no project config, so any empty dir resolves the same
  const { maxPromptTokens = null } = resolveContextConfig(tmpdir())
  const toolsConfig = resolveToolsConfig(tmpdir())
  const ollamaVersion = dependencies.readOllamaVersion
    ? await dependencies.readOllamaVersion()
    : await readOllamaVersion(host)
  const hardware = local
    ? dependencies.readHardware
      ? await dependencies.readHardware()
      : await readHardware()
    : null
  return {
    digests,
    metadata: {
      coral: {
        revision: git('rev-parse', 'HEAD').toString().trim(),
        diff: workingDiff(),
      },
      ollamaVersion,
      nodeVersion: process.version,
      server: local ? 'local' : 'remote',
      hardware,
      set,
      taskSet: taskSetHash(set),
      tasks: tasks.map((task) => task.id),
      tools: offeredToolNames(
        baseTools,
        models,
        installed,
        toolsConfig,
        tmpdir()
      ),
      ...rest,
      userConfig: { maxPromptTokens, tools: toolsConfig },
    },
  }
}
