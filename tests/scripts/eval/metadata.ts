// tests/scripts/eval/metadata.ts
// record what an eval run depended on, w/o naming the user or the machine

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cpus, homedir, hostname, tmpdir, totalmem, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveContextConfig } from '../../../src/config/context.js'
import { resolveToolsConfig } from '../../../src/config/tools.js'
import { OllamaClient } from '../../../src/ollama/client.js'
import { modelLookupKey } from '../../../src/ollama/model-name.js'
import { parseModelRef } from '../../../src/providers/model-ref.js'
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
const SHARED_SOURCES = ['grade.ts', 'check-runner.ts']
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

// a tag can be re-pulled between runs, so the digest is the model's identity
async function readDigests(models: string[], host: string): Promise<string[]>
{
  const installed = await new OllamaClient(host).listModels()
  return models.map((model) =>
  {
    if (parseModelRef(model).provider !== 'ollama') return 'hosted'
    const key = modelLookupKey(model)
    const match = installed.find(({ name }) => modelLookupKey(name) === key)
    if (!match?.digest) throw new Error(`${model} is not installed in Ollama`)
    return match.digest
  })
}

// throws when a fact is unreadable, before any model time is spent
export async function collectMetadata(
  models: string[],
  tasks: EvalTask[],
  settings: EvalSettings
): Promise<{ metadata: RunMetadata; digests: string[] }>
{
  const { host, ...rest } = settings
  const local = isLocalServer(host)
  const { set } = tasks[0]!
  // eval workspaces hold no project config, so any empty dir resolves the same
  const { maxPromptTokens = null } = resolveContextConfig(tmpdir())
  return {
    digests: await readDigests(models, host),
    metadata: {
      coral: {
        revision: git('rev-parse', 'HEAD').toString().trim(),
        diff: workingDiff(),
      },
      ollamaVersion: await readOllamaVersion(host),
      server: local ? 'local' : 'remote',
      hardware: local ? await readHardware() : null,
      set,
      taskSet: taskSetHash(set),
      tasks: tasks.map((task) => task.id),
      ...rest,
      userConfig: { maxPromptTokens, tools: resolveToolsConfig(tmpdir()) },
    },
  }
}
