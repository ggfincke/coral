// src/agent/request/project-context.ts
// project context loading for conversation starts

import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { createIgnoredEntrySet } from '../../shared/ignored-entries.js'
import {
  compareProjectTreeEntries,
  formatProjectTreeEntryName,
  shouldIncludeProjectTreeEntry,
} from '../../shared/project-tree.js'
import {
  isOutsideRootError,
  readRegularFileSync,
} from '../../utils/file-read.js'
import { CHARS_PER_TOKEN } from '../../utils/limits.js'

// cap the bytes read from any single context file
const MAX_CONTEXT_FILE_BYTES = 8_192

// cap injected context before num_ctx is known
const DEFAULT_TOTAL_CHARS = 16_384

// reserve about one eighth of the pinned context window for project context
const PROJECT_CONTEXT_FRACTION = 0.125
const MIN_TOTAL_CHARS = 4_096
const MAX_TOTAL_CHARS = 32_768

// standing project instructions in priority order; only the first present
// file loads, since manifests & READMEs are one read_file away
const INSTRUCTION_FILES: { name: string; label: string }[] = [
  { name: '.coral.md', label: 'Project Instructions (.coral.md)' },
  { name: 'AGENTS.md', label: 'Agent Instructions (AGENTS.md)' },
  { name: 'CLAUDE.md', label: 'Agent Instructions (CLAUDE.md)' },
]

// root manifests that identify the project type
const PROJECT_TYPES: { names: string[]; type: string }[] = [
  { names: ['package.json'], type: 'Node.js/JavaScript' },
  { names: ['pyproject.toml', 'requirements.txt'], type: 'Python' },
  { names: ['Cargo.toml'], type: 'Rust' },
  { names: ['go.mod'], type: 'Go' },
  { names: ['Gemfile'], type: 'Ruby' },
  { names: ['pom.xml', 'build.gradle'], type: 'Java/JVM' },
]

// directories to skip in the project tree
const IGNORED_DIRS = createIgnoredEntrySet()

// loaded project context
interface ContextFile
{
  readonly label: string
  readonly name: string
  readonly content: string
}

interface RootEntry
{
  name: string
  isDir: boolean
  isSymlink: boolean
}

/** Immutable filesystem observations reused throughout one prompt fit. */
export interface ProjectContextSnapshot
{
  readonly rootSummary: string
  readonly files: readonly ContextFile[]
  // user-facing lines about instruction files that were not loaded; never sent
  // to the model
  readonly notices: readonly string[]
}

export interface ProjectContextOptions
{
  maxTotalChars?: number
}

export function projectContextBudgetForWindow(contextWindow: number): number
{
  if (!Number.isFinite(contextWindow) || contextWindow <= 0)
  {
    return DEFAULT_TOTAL_CHARS
  }

  const chars = Math.floor(
    contextWindow * CHARS_PER_TOKEN * PROJECT_CONTEXT_FRACTION
  )
  return Math.min(Math.max(chars, MIN_TOTAL_CHARS), MAX_TOTAL_CHARS)
}

// a context file's body, or why it was not loaded
type ContextFileRead =
  | { status: 'loaded'; content: string }
  | { status: 'absent' }
  | { status: 'outside' }
  | { status: 'unreadable' }

// read one context file within the byte limit; only a missing or blank file
// counts as absent, so the caller can skip anything else visibly
function readContextFile(cwd: string, name: string): ContextFileRead
{
  try
  {
    const read = readRegularFileSync(
      join(cwd, name),
      MAX_CONTEXT_FILE_BYTES,
      cwd
    )
    if (read.truncated)
    {
      // leave a partial trailing UTF-8 code point out of the retained prefix
      const content =
        new StringDecoder('utf8').write(read.bytes) + '\n… (truncated)'
      return { status: 'loaded', content }
    }
    const content = read.bytes.toString('utf8')
    return content.trim() ? { status: 'loaded', content } : { status: 'absent' }
  }
  catch (err)
  {
    if (isOutsideRootError(err)) return { status: 'outside' }
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { status: 'absent' }
      : { status: 'unreadable' }
  }
}

// nearest instruction file above cwd in the same repository; parents are
// outside the workspace, so this only looks for one to mention
function findParentInstructionFile(cwd: string): string | null
{
  let found: string | null = null
  let dir = cwd
  while (!existsSync(join(dir, '.git')))
  {
    const parent = dirname(dir)
    // not in a repository, so files further up are unrelated
    if (parent === dir) return null
    dir = parent
    found ??=
      INSTRUCTION_FILES.map(({ name }) => join(dir, name)).find((path) =>
        existsSync(path)
      ) ?? null
  }
  return found
}

function readDirectory(dir: string): RootEntry[] | null
{
  try
  {
    return readdirSync(dir, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isDir: entry.isDirectory(),
      isSymlink: entry.isSymbolicLink(),
    }))
  }
  catch
  {
    return null
  }
}

// control & line-separator characters let a file name start its own prompt line
const LINE_BREAKING_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/gu

// quote a name that could break out of the one-line entry list; JSON escapes
// only C0 controls, so C1, DEL & line separators are escaped here
function formatRootEntryName(entry: RootEntry): string
{
  const name = formatProjectTreeEntryName(entry)
  if (!name.match(LINE_BREAKING_CHARS)) return name
  return JSON.stringify(name).replace(
    LINE_BREAKING_CHARS,
    (char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`
  )
}

// root summaries include hidden entries
function formatRootSummary(cwd: string, root: RootEntry[] | null): string
{
  if (!root)
  {
    return `Project name: ${basename(cwd)}\nTop-level entries: unavailable`
  }
  const entries = root
    .filter((entry) => shouldIncludeProjectTreeEntry(entry.name, IGNORED_DIRS))
    .sort(compareProjectTreeEntries)
    .slice(0, 12)
    .map(formatRootEntryName)
  const suffix = entries.length === 12 ? ' (truncated)' : ''
  const summary = entries.length > 0 ? entries.join(', ') : '(empty)'
  const projectType = detectProjectType(root)
  const typeLine = projectType ? `\nProject type: ${projectType}` : ''
  return `Project name: ${basename(cwd)}${typeLine}\nTop-level entries${suffix}: ${summary}`
}

// detect the project type from root manifests
function detectProjectType(root: readonly RootEntry[]): string | null
{
  const names = new Set(
    root.filter((entry) => !entry.isDir).map((entry) => entry.name)
  )
  return (
    PROJECT_TYPES.find((candidate) =>
      candidate.names.some((name) => names.has(name))
    )?.type ?? null
  )
}

// capture filesystem state once; rendering different budgets never rereads it
export function captureProjectContext(
  cwd: string,
  options: ProjectContextOptions = {}
): ProjectContextSnapshot
{
  const root = readDirectory(cwd)
  const loaded: ContextFile[] = []
  const notices: string[] = []
  if (Math.floor(options.maxTotalChars ?? DEFAULT_TOTAL_CHARS) > 0)
  {
    for (const { name, label } of INSTRUCTION_FILES)
    {
      const read = readContextFile(cwd, name)
      if (read.status === 'outside')
      {
        notices.push(`${name} links outside the workspace; not loaded`)
      }
      if (read.status === 'unreadable')
      {
        notices.push(`${name} could not be read; not loaded`)
      }
      if (read.status !== 'loaded') continue
      loaded.push(Object.freeze({ label, name, content: read.content }))
      break
    }
    const parentFile = findParentInstructionFile(cwd)
    if (parentFile)
    {
      notices.push(
        `${relative(cwd, parentFile)} is above the workspace; not loaded`
      )
    }
  }
  return Object.freeze({
    rootSummary: formatRootSummary(cwd, root),
    files: Object.freeze(loaded),
    notices: Object.freeze(notices),
  })
}

// longer than any backtick run in the body, so the body cannot close it
function fenceFor(body: string): string
{
  const runs = body.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  return '`'.repeat(Math.max(3, longest + 1))
}

export function renderProjectContext(
  snapshot: ProjectContextSnapshot,
  options: ProjectContextOptions = {}
): string
{
  const maxTotalChars = Math.max(
    0,
    Math.floor(options.maxTotalChars ?? DEFAULT_TOTAL_CHARS)
  )
  if (maxTotalChars === 0) return ''

  const loaded = snapshot.files
  if (loaded.length === 0)
  {
    return ''
  }

  const sections: string[] = []
  const appendIfFits = (section: string): boolean =>
  {
    const separator = sections.length > 0 ? '\n\n' : ''
    if (
      sections.join('\n\n').length + separator.length + section.length >
      maxTotalChars
    )
    {
      return false
    }
    sections.push(section)
    return true
  }

  // charge formatting and truncation markers against the same cap
  for (const file of loaded)
  {
    const body = file.content.trim()
    const fence = fenceFor(body)
    const prefix = `### ${file.label}\n\n${fence}\n`
    const suffix = `\n${fence}`
    const full = `${prefix}${body}${suffix}`
    if (appendIfFits(full)) continue

    const separator = sections.length > 0 ? '\n\n' : ''
    const marker = '\n… (truncated to fit budget)'
    const used = sections.join('\n\n').length
    const bodyBudget =
      maxTotalChars -
      used -
      separator.length -
      prefix.length -
      suffix.length -
      marker.length
    if (bodyBudget > 0)
    {
      sections.push(`${prefix}${body.slice(0, bodyBudget)}${marker}${suffix}`)
    }
    break
  }

  return sections.join('\n\n')
}

// gather available project context into one bounded block
export function gatherProjectContext(
  cwd: string,
  options: ProjectContextOptions = {}
): string
{
  if (Math.floor(options.maxTotalChars ?? DEFAULT_TOTAL_CHARS) <= 0) return ''
  return renderProjectContext(captureProjectContext(cwd, options), options)
}
