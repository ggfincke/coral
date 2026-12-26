// tests/scripts/eval/grade.ts
// deterministic grader helpers used by eval tasks

import { readFile, readdir } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { describeExit, runSandboxed } from './check-runner.js'
import type { GradeResult } from './types.js'

// default text extensions walked by treeContains/treeFreeOf
const DEFAULT_TEXT_EXTS = ['.js', '.mjs', '.ts', '.json', '.txt']

// dirs never descended into during a tree walk
const SKIP_DIRS = new Set(['node_modules', '.git'])

// read a file under dir; null when missing. any other error says nothing about
// the agent's work, so it throws & leaves the run ungraded
export async function readFileSafe(
  dir: string,
  rel: string
): Promise<string | null>
{
  try
  {
    return await readFile(join(dir, rel), 'utf-8')
  }
  catch (err)
  {
    // ENOTDIR means a parent became a file; EISDIR means the target is a folder
    const { code } = err as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR')
    {
      return null
    }
    throw err
  }
}

// read & parse JSON under dir; null when missing or invalid
export async function readJson(
  dir: string,
  rel: string
): Promise<unknown | null>
{
  const text = await readFileSafe(dir, rel)
  if (text === null) return null
  try
  {
    return JSON.parse(text)
  }
  catch
  {
    return null
  }
}

// case-insensitive substring match against the agent's final answer
export function answerContains(finalText: string, needle: string): boolean
{
  return finalText.toLowerCase().includes(needle.toLowerCase())
}

export function escapeRegExp(text: string): string
{
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// escape a test name the way the TAP reporter does, then for a RegExp
function tapNamePattern(name: string): string
{
  return escapeRegExp(name.replace(/\\/g, '\\\\').replace(/#/g, '\\#'))
}

// run node --test w/ the TAP reporter & require each named test to report ok;
// exit 0 alone is not enough since a source that exits early also exits 0
export async function runLockedTests(
  dir: string,
  testPaths: string[],
  testNames: string[]
): Promise<GradeResult>
{
  if (testNames.length === 0)
  {
    throw new Error('runLockedTests needs at least one expected test name')
  }
  // the macOS sandbox denies forks, so the files share one process
  const result = await runSandboxed(dir, [
    '--test',
    '--test-isolation=none',
    '--test-reporter=tap',
    ...testPaths,
  ])
  const { code, stdout } = result
  if (code !== 0)
  {
    return { passed: false, detail: `node --test ${describeExit(result)}` }
  }
  const missing = testNames.filter(
    (name) =>
      !new RegExp(`^\\s*ok \\d+ - ${tapNamePattern(name)}$`, 'm').test(stdout)
  )
  if (missing.length > 0)
  {
    return {
      passed: false,
      detail: `node --test exited 0 but did not pass: ${missing.join(', ')}`,
    }
  }
  return { passed: true, detail: 'node --test passed' }
}

// recursively collect text-file paths under dir, skipping node_modules/.git
async function collectTextFiles(
  dir: string,
  exts: string[]
): Promise<string[]>
{
  const found: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })

  for (const entry of entries)
  {
    const full = join(dir, entry.name)
    if (entry.isDirectory())
    {
      if (SKIP_DIRS.has(entry.name)) continue
      found.push(...(await collectTextFiles(full, exts)))
    }
    else if (entry.isFile() && exts.includes(extname(entry.name)))
    {
      found.push(full)
    }
  }

  return found
}

// true when pattern matches the contents of any walked text file
export async function treeContains(
  dir: string,
  pattern: RegExp,
  includeExt?: string[]
): Promise<boolean>
{
  const exts = includeExt ?? DEFAULT_TEXT_EXTS
  const files = await collectTextFiles(dir, exts)

  for (const file of files)
  {
    const text = await readFile(file, 'utf-8')
    if (pattern.test(text)) return true
  }

  return false
}

// true when pattern matches nowhere across the walked text files
export async function treeFreeOf(
  dir: string,
  pattern: RegExp,
  includeExt?: string[]
): Promise<boolean>
{
  return !(await treeContains(dir, pattern, includeExt))
}
