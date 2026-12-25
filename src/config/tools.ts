// src/config/tools.ts
// user and project tool profile resolution

import {
  assertCoralConfigReadable,
  isSameCoralConfigFile,
  loadProjectConfig,
  loadUserConfig,
} from './project-config.js'
import { isPlainObject } from '../utils/guards.js'
import { normalizeToolName } from '../utils/tool-name.js'
import {
  builtInToolRegistrations,
  getBuiltInToolRegistration,
} from '../tools/catalog.js'

export interface ToolsConfig
{
  disabled: readonly string[]
  localTask: boolean
  // offer git_add, git_commit, git_switch & git_push to local models
  localGitWrite: boolean
}

// ignore malformed fields and names outside the built-in tool registry
export function resolveToolsConfig(cwd: string): ToolsConfig
{
  assertCoralConfigReadable(cwd)
  const user = loadUserConfig().tools
  const project = loadProjectConfig(cwd).tools
  const disabled = new Set<string>()
  let localTask = false
  let localGitWrite = false
  for (const raw of [user, project])
  {
    if (!isPlainObject(raw)) continue
    if (Array.isArray(raw.disabled))
    {
      for (const name of raw.disabled)
      {
        if (typeof name === 'string' && getBuiltInToolRegistration(name))
        {
          disabled.add(name)
        }
      }
    }
    if (typeof raw.localTask === 'boolean') localTask = raw.localTask
    if (typeof raw.localGitWrite === 'boolean')
    {
      localGitWrite = raw.localGitWrite
    }
  }
  return { disabled: [...disabled], localTask, localGitWrite }
}

// report ignored entries in tools config so typos do not vanish silently
export function toolsConfigIssues(cwd: string): string[]
{
  const builtIns = new Map(
    builtInToolRegistrations.map(({ name }) => [normalizeToolName(name), name])
  )
  const sources: Array<readonly [string, unknown]> = [
    ['~/.coral.json', loadUserConfig().tools],
    ...(isSameCoralConfigFile(cwd)
      ? []
      : [['.coral.json', loadProjectConfig(cwd).tools] as const]),
  ]
  const issues: string[] = []
  for (const [file, raw] of sources)
  {
    if (raw === undefined) continue
    if (!isPlainObject(raw))
    {
      issues.push(`${file}: tools must be an object`)
      continue
    }
    if (raw.disabled !== undefined)
    {
      if (!Array.isArray(raw.disabled))
      {
        issues.push(`${file}: tools.disabled must be an array`)
      }
      else
      {
        for (const item of raw.disabled)
        {
          if (typeof item !== 'string')
          {
            issues.push(
              `${file}: tools.disabled entry is ignored, expected a tool name string`
            )
            continue
          }
          if (getBuiltInToolRegistration(item)) continue
          const known = builtIns.get(normalizeToolName(item))
          issues.push(
            known
              ? `${file}: tools.disabled entry "${item}" is ignored, use ${known}`
              : `${file}: tools.disabled entry "${item}" is ignored, unknown built-in tool`
          )
        }
      }
    }
    for (const key of ['localTask', 'localGitWrite'] as const)
    {
      if (raw[key] !== undefined && typeof raw[key] !== 'boolean')
      {
        issues.push(`${file}: tools.${key} is ignored, expected a boolean`)
      }
    }
  }
  return issues
}
