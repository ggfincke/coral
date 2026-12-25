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
import { formatBytes } from '../../utils/bytes.js'
import {
  isOutsideRootError,
  readRegularFileSync,
} from '../../utils/file-read.js'
import { CHARS_PER_TOKEN } from '../../utils/limits.js'
import { truncateToLineBoundary } from '../../utils/truncate-output.js'

// cap the bytes read from any single context file
const MAX_CONTEXT_FILE_BYTES = 8_192

// room for one 8 KiB file plus its heading, fence, and truncation marker
const MAX_TOTAL_CHARS = MAX_CONTEXT_FILE_BYTES + 256

// cap injected context before num_ctx is known
const DEFAULT_TOTAL_CHARS = MAX_TOTAL_CHARS

// reserve about one eighth of small windows; never exceed one read file
const PROJECT_CONTEXT_FRACTION = 0.125
const MIN_TOTAL_CHARS = 4_096

// standing project instructions in priority order; only the first present
// file loads, since manifests & READMEs are one read_file away
const INSTRUCTION_FILES: { name: string; label: string }[] = [
  { name: '.coral.md', label: 'Project Instructions (.coral.md)' },
  { name: 'AGENTS.md', label: 'Agent Instructions (AGENTS.md)' },
  { name: 'CLAUDE.md', label: 'Agent Instructions (CLAUDE.md)' },
]

export const INSTRUCTION_FILE_NAMES = INSTRUCTION_FILES.map(({ name }) => name)

// root manifests that identify the project type
const PROJECT_TYPES: { names: string[]; type: string }[] = [
  { names: ['package.json'], type: 'Node.js/JavaScript' },
  { names: ['pyproject.toml', 'requirements.txt'], type: 'Python' },
  { names: ['Cargo.toml'], type: 'Rust' },
  { names: ['go.mod'], type: 'Go' },
  { names: ['Gemfile'], type: 'Ruby' },
  { names: ['pom.xml', 'build.gradle'], type: 'Java/JVM' },
]

// noise to leave out of the root summary
const IGNORED_ENTRIES = createIgnoredEntrySet()
const MAX_ROOT_ENTRIES = 12

// loaded project context
interface ContextFile
{
  readonly label: string
  readonly name: string
  // as the model would open it with read_file
  readonly path: string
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
  // user-facing lines about instruction files that were not loaded or were
  // truncated; never sent to the model
  readonly notices: readonly string[]
}

export interface ProjectContextOptions
{
  maxTotalChars?: number
  // where cwd sits below the folder read_file works from, if it is not that one
  folder?: string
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

function totalCharBudget(options: ProjectContextOptions): number
{
  return Math.max(0, Math.floor(options.maxTotalChars ?? DEFAULT_TOTAL_CHARS))
}

// a context file's body, or why it was not loaded
type ContextFileRead =
  | { status: 'loaded'; content: string; truncated: boolean }
  | { status: 'absent' }
  | { status: 'outside' }
  | { status: 'unreadable' }

// read one context file within the byte limit; only a missing or blank file
// counts as absent, so the caller can skip anything else visibly
function readContextFile(
  cwd: string,
  name: string,
  shownPath: string
): ContextFileRead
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
        new StringDecoder('utf8').write(read.bytes) +
        `\n… (truncated; read ${shownPath} for the rest)`
      return { status: 'loaded', content, truncated: true }
    }
    const content = read.bytes.toString('utf8')
    return content.trim()
      ? { status: 'loaded', content, truncated: false }
      : { status: 'absent' }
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
  const visible = root
    .filter((entry) => shouldIncludeProjectTreeEntry(entry, IGNORED_ENTRIES))
    .sort(compareProjectTreeEntries)
  const entries = visible.slice(0, MAX_ROOT_ENTRIES).map(formatRootEntryName)
  const suffix = visible.length > MAX_ROOT_ENTRIES ? ' (truncated)' : ''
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

interface RenderedContextFile
{
  text: string
  truncated: boolean
  keptChars: number
}

// longer than any backtick run in the body, so the body cannot close it
function fenceFor(body: string): string
{
  const runs = body.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  return '`'.repeat(Math.max(3, longest + 1))
}

// render one loaded file inside maxTotalChars; the truncation notice uses the
// same cut, so it names what the model really gets
function renderContextFile(
  file: ContextFile,
  maxTotalChars: number
): RenderedContextFile
{
  const body = file.content.trim()
  const fence = fenceFor(body)
  const prefix = `### ${file.label}\n\n${fence}\n`
  const suffix = `\n${fence}`
  const full = `${prefix}${body}${suffix}`
  if (full.length <= maxTotalChars)
  {
    return { text: full, truncated: false, keptChars: body.length }
  }

  const marker = `\n… (truncated to fit budget; read ${file.path} for the rest)`
  const bodyBudget =
    maxTotalChars - prefix.length - suffix.length - marker.length
  const kept =
    bodyBudget > 0 ? truncateToLineBoundary(body, bodyBudget).head : ''
  if (kept.length === 0)
  {
    return { text: '', truncated: true, keptChars: 0 }
  }
  return {
    text: `${prefix}${kept}${marker}${suffix}`,
    truncated: true,
    keptChars: kept.length,
  }
}

// one user-facing line for a file whose end the model does not get
function truncationNotice(
  file: ContextFile,
  readTruncated: boolean,
  maxTotalChars: number
): string | null
{
  const { truncated, keptChars } = renderContextFile(file, maxTotalChars)
  if (truncated)
  {
    return keptChars === 0
      ? `${file.name} does not fit this context window; not loaded`
      : `${file.name} is too long for this context window; only the first ${keptChars.toLocaleString('en-US')} characters are loaded`
  }
  const limit = formatBytes(MAX_CONTEXT_FILE_BYTES)
  return readTruncated
    ? `${file.name} is over ${limit}; only the first ${limit} is loaded`
    : null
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
  const maxTotalChars = totalCharBudget(options)
  if (maxTotalChars > 0)
  {
    for (const { name, label } of INSTRUCTION_FILES)
    {
      const path = options.folder ? join(options.folder, name) : name
      const read = readContextFile(cwd, name, path)
      if (read.status === 'outside')
      {
        notices.push(`${name} links outside the workspace; not loaded`)
      }
      if (read.status === 'unreadable')
      {
        notices.push(`${name} could not be read; not loaded`)
      }
      if (read.status !== 'loaded') continue
      const file = Object.freeze({ label, name, path, content: read.content })
      const notice = truncationNotice(file, read.truncated, maxTotalChars)
      if (notice) notices.push(notice)
      loaded.push(file)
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

export function renderProjectContext(
  snapshot: ProjectContextSnapshot,
  options: ProjectContextOptions = {}
): string
{
  const maxTotalChars = totalCharBudget(options)
  if (maxTotalChars === 0 || snapshot.files.length === 0) return ''

  const sections: string[] = []
  let used = 0
  // charge formatting and truncation markers against the same cap
  for (const file of snapshot.files)
  {
    const separator = sections.length > 0 ? 2 : 0
    const remaining = maxTotalChars - used - separator
    if (remaining <= 0) break
    const rendered = renderContextFile(file, remaining)
    if (!rendered.text) break
    sections.push(rendered.text)
    used += separator + rendered.text.length
    if (rendered.truncated) break
  }

  return sections.join('\n\n')
}

// gather available project context into one bounded block
export function gatherProjectContext(
  cwd: string,
  options: ProjectContextOptions = {}
): string
{
  if (totalCharBudget(options) === 0) return ''
  return renderProjectContext(captureProjectContext(cwd, options), options)
}
