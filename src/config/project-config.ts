// src/config/project-config.ts
// user and project Coral config loading

import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readJsonObjectFile } from '../utils/json.js'
import { isPlainObject } from '../utils/guards.js'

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
  mtimeMs: number
  config: Record<string, unknown>
}

const configCache = new Map<string, CachedConfig>()

// load one JSON object without interpreting its section values
function loadCoralConfigFile(path: string): Record<string, unknown>
{
  let mtimeMs: number
  try
  {
    mtimeMs = statSync(path).mtimeMs
  }
  catch
  {
    return {}
  }

  const cached = configCache.get(path)
  if (cached && cached.mtimeMs === mtimeMs) return cached.config

  const config = readJsonObjectFile(path) ?? {}
  configCache.set(path, { mtimeMs, config })
  return config
}

// load the user-level ~/.coral.json file
export function loadUserConfig(): UserCoralConfig
{
  const config = loadCoralConfigFile(join(homedir(), '.coral.json'))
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

// load the project-level .coral.json file
export function loadProjectConfig(cwd: string): ProjectCoralConfig
{
  const config = loadCoralConfigFile(resolve(cwd, '.coral.json'))
  const result: ProjectCoralConfig = {}
  if (config.permissions !== undefined) result.permissions = config.permissions
  if (config.tools !== undefined) result.tools = config.tools
  if (config.retrieval !== undefined) result.retrieval = config.retrieval
  if (config.context !== undefined) result.context = config.context
  if (config.verify !== undefined) result.verify = config.verify
  return result
}
