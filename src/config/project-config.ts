// src/config/project-config.ts
// user and project Coral config loading

import { type BigIntStats, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { HOSTED_PROVIDERS } from '../providers/model-ref.js'
import { userHome } from '../utils/coral-home.js'
import { toErrorMessage } from '../utils/errors.js'
import { readRegularFileSync } from '../utils/file-read.js'
import { isPlainObject, positiveInteger } from '../utils/guards.js'

const MAX_CONFIG_BYTES = 1_048_576
const HOSTED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

const DURATION_UNIT_SECONDS: ReadonlyMap<string, number> = new Map([
  ['s', 1],
  ['m', 60],
  ['h', 3_600],
])

// Ollama parses durations as signed 64-bit nanoseconds, so a longer one would
// fail every request that carries it
const MAX_DURATION_SECONDS = Number((2n ** 63n - 1n) / 10n ** 9n)

interface SharedCoralConfig
{
  permissions?: unknown
  tools?: unknown
  context?: unknown
}

export interface UserCoralConfig extends SharedCoralConfig
{
  mcp?: unknown
  // hosted inference tuning stays user-only so a cloned repo cannot raise spend
  providers?: unknown
  // catalog preferences stay user-only; installed skills remain loadable
  skills?: { localAllowlist?: string[] }
  // facts about this machine's Ollama server stay user-only so a cloned repo
  // cannot oversize the pinned window
  ollama?: unknown
}

export interface ProjectCoralConfig extends SharedCoralConfig
{
  retrieval?: unknown
  verify?: unknown
}

interface CachedConfig
{
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  ino: bigint
  config: Record<string, unknown>
  // why an existing file could not be used
  problem?: string
}

interface LoadedConfigFile
{
  config: Record<string, unknown>
  problem?: string
}

const configCache = new Map<string, CachedConfig>()

function userConfigPath(): string
{
  return resolve(userHome(), '.coral.json')
}

function projectConfigPath(cwd: string): string
{
  return resolve(cwd, '.coral.json')
}

export function isSameCoralConfigFile(cwd: string): boolean
{
  return userConfigPath() === projectConfigPath(cwd)
}

function parseCoralConfig(path: string, root?: string): LoadedConfigFile
{
  try
  {
    // a cloned repo can link its file to a device that never ends
    const file = readRegularFileSync(path, MAX_CONFIG_BYTES, root)
    if (file.truncated)
      return { config: {}, problem: `${path} is larger than 1 MiB` }
    // editors on Windows can save a byte order mark, which JSON.parse refuses
    const text = file.bytes.toString('utf-8').replace(/^\uFEFF/, '')
    // an empty file holds no rule that could be lost
    if (!text.trim()) return { config: {} }
    const parsed: unknown = JSON.parse(text)
    if (isPlainObject(parsed)) return { config: parsed }
    return { config: {}, problem: `${path} must hold one JSON object` }
  }
  catch (error)
  {
    return {
      config: {},
      problem: `${path} could not be read as JSON: ${toErrorMessage(error)}`,
    }
  }
}

// load one JSON object without interpreting its section values; an absent file
// is empty, a file that cannot be used is empty w/ a problem. w/ a root, a link
// that leaves it cannot be used
function readCoralConfigFile(path: string, root?: string): LoadedConfigFile
{
  let stats: BigIntStats
  try
  {
    stats = statSync(path, { bigint: true })
  }
  catch (error)
  {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR')
    {
      configCache.delete(path)
      return { config: {} }
    }
    return { config: {}, problem: `${path}: ${toErrorMessage(error)}` }
  }

  const cached = configCache.get(path)
  if (
    cached &&
    cached.mtimeNs === stats.mtimeNs &&
    cached.ctimeNs === stats.ctimeNs &&
    cached.size === stats.size &&
    cached.ino === stats.ino
  )
  {
    return cached
  }

  const entry: CachedConfig = {
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    size: stats.size,
    ino: stats.ino,
    ...parseCoralConfig(path, root),
  }
  configCache.set(path, entry)
  return entry
}

function readUserConfigFile(): LoadedConfigFile
{
  return readCoralConfigFile(userConfigPath())
}

// in the home folder this is the user's own file, which may link anywhere
function readProjectConfigFile(cwd: string): LoadedConfigFile
{
  return isSameCoralConfigFile(cwd)
    ? readUserConfigFile()
    : readCoralConfigFile(projectConfigPath(cwd), cwd)
}

// the user or project file exists but cannot be used, so any rule in it is
// unknown; callers that grant tools must stop instead of using the defaults
export function assertCoralConfigReadable(cwd: string): void
{
  for (const { problem } of [
    readUserConfigFile(),
    readProjectConfigFile(cwd),
  ])
  {
    if (problem) throw new Error(`${problem}. Fix or remove it, then retry.`)
  }
}

function contextFieldIssues(file: string, raw: unknown): string[]
{
  if (raw === undefined) return []
  if (!isPlainObject(raw)) return [`${file}: context must be an object`]
  const issues: string[] = []
  for (const key of ['maxNumCtx', 'maxPromptTokens'] as const)
  {
    if (raw[key] !== undefined && positiveInteger(raw[key]) === undefined)
    {
      issues.push(
        `${file}: context.${key} is ignored, expected a positive integer`
      )
    }
  }
  return issues
}

function providerFieldIssues(raw: unknown): string[]
{
  if (raw === undefined) return []
  if (!isPlainObject(raw)) return ['~/.coral.json: providers must be an object']
  const issues: string[] = []
  for (const name of HOSTED_PROVIDERS)
  {
    const section = raw[name]
    if (section === undefined) continue
    if (!isPlainObject(section))
    {
      issues.push(`~/.coral.json: providers.${name} must be an object`)
      continue
    }
    if (
      section.maxContextTokens !== undefined &&
      positiveInteger(section.maxContextTokens) === undefined
    )
    {
      issues.push(
        `~/.coral.json: providers.${name}.maxContextTokens is ignored, expected a positive integer`
      )
    }
    if (
      section.effort !== undefined &&
      (typeof section.effort !== 'string' ||
        !HOSTED_EFFORTS.has(section.effort.trim().toLowerCase()))
    )
    {
      issues.push(
        `~/.coral.json: providers.${name}.effort is ignored, use low, medium, high, xhigh or max`
      )
    }
  }
  return issues
}

// report wrong-typed section fields that config resolvers drop
export function scalarConfigIssues(cwd: string): string[]
{
  const user = loadUserConfig()
  const project = loadProjectConfig(cwd)
  const issues = [
    ...contextFieldIssues('~/.coral.json', user.context),
    ...providerFieldIssues(user.providers),
  ]
  if (!isSameCoralConfigFile(cwd))
  {
    issues.push(...contextFieldIssues('.coral.json', project.context))
  }
  if (project.verify !== undefined)
  {
    if (!isPlainObject(project.verify))
      issues.push('.coral.json: verify must be an object')
    else if (
      project.verify.enabled !== undefined &&
      typeof project.verify.enabled !== 'boolean'
    )
      issues.push('.coral.json: verify.enabled is ignored, expected a boolean')
  }
  if (project.retrieval !== undefined)
  {
    if (!isPlainObject(project.retrieval))
      issues.push('.coral.json: retrieval must be an object')
    else if (
      project.retrieval.embeddingModel !== undefined &&
      (typeof project.retrieval.embeddingModel !== 'string' ||
        !project.retrieval.embeddingModel.trim())
    )
      issues.push(
        '.coral.json: retrieval.embeddingModel is ignored, expected a nonempty string'
      )
  }
  return issues
}

// load the user-level ~/.coral.json file
export function loadUserConfig(): UserCoralConfig
{
  const { config } = readUserConfigFile()
  const result: UserCoralConfig = {}
  if (config.permissions !== undefined) result.permissions = config.permissions
  if (config.tools !== undefined) result.tools = config.tools
  if (config.context !== undefined) result.context = config.context
  if (config.mcp !== undefined) result.mcp = config.mcp
  if (config.providers !== undefined) result.providers = config.providers
  if (config.ollama !== undefined) result.ollama = config.ollama
  if (
    isPlainObject(config.skills) &&
    Array.isArray(config.skills.localAllowlist) &&
    config.skills.localAllowlist.every((name) => typeof name === 'string')
  )
  {
    result.skills = { localAllowlist: [...config.skills.localAllowlist] }
  }
  return result
}

// how long Ollama keeps a model loaded, from ~/.coral.json ollama.keepAlive
// only so a cloned repo cannot hold GPU memory; unset or unusable is undefined
export function resolveOllamaKeepAlive(): string | undefined
{
  const raw = loadUserConfig().ollama
  const value = isPlainObject(raw) ? raw.keepAlive : undefined
  if (typeof value !== 'string') return undefined
  const [, digits, unit] = /^(\d+)([smh])$/.exec(value.trim()) ?? []
  const count = Number(digits)
  const seconds = count * (DURATION_UNIT_SECONDS.get(unit ?? '') ?? NaN)
  return seconds > 0 && seconds <= MAX_DURATION_SECONDS
    ? `${count}${unit}`
    : undefined
}

// load the project-level .coral.json file
export function loadProjectConfig(cwd: string): ProjectCoralConfig
{
  const { config } = readProjectConfigFile(cwd)
  const result: ProjectCoralConfig = {}
  if (config.permissions !== undefined) result.permissions = config.permissions
  if (config.tools !== undefined) result.tools = config.tools
  if (config.retrieval !== undefined) result.retrieval = config.retrieval
  if (config.context !== undefined) result.context = config.context
  if (config.verify !== undefined) result.verify = config.verify
  return result
}
