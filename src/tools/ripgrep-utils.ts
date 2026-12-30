// src/tools/ripgrep-utils.ts
// shared ripgrep execution and error handling

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, constants, lstat, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { ToolResult } from './tool.js'
import { getCwd } from '../cwd.js'
import { checkWorkspacePath } from '../shared/workspace-path.js'
import { formatProjectPath } from '../shared/project-tree.js'
import { isPathInsideProject } from '../utils/path-containment.js'
import { BoundedOutput, childProcessEnv } from '../utils/process.js'
import { toErrorMessage } from '../utils/errors.js'
import { runGitCommand } from '../utils/git.js'
import { ItemPage } from '../utils/truncate-output.js'
import { GrepStream } from './grep-stream.js'

interface RgSearchTarget
{
  searchPath: string
  // folder rg runs in; it matches a glob w/ a slash from there
  cwd: string
  isProjectPath: boolean
  // searched path as seen from cwd, '' when a glob already starts there
  globPrefix: string
  // spellings of cwd an absolute pattern may start with
  roots: string[]
  // real searched folder; unset for a file or a path that cannot be opened
  folder?: string
  inRepository: boolean
  // flags that make rg honor .gitignore where it would not by default
  ignoreArgs: string[]
  error?: string
}

// real path of a folder a process can run in, else undefined
async function realFolder(path: string): Promise<string | undefined>
{
  try
  {
    const real = await realpath(path)
    if (!(await stat(real)).isDirectory()) return undefined
    await access(real, constants.X_OK)
    return real
  }
  catch
  {
    return undefined
  }
}

// rg reads .gitignore only below a .git, so a plain folder needs a flag. a
// .gitignore above the project was not written for it & may hold just '*',
// so then rg ignores all parents & gets the rules that do count by name
function ignoreRules(
  folder: string,
  project: string
): Pick<RgSearchTarget, 'inRepository' | 'ignoreArgs'>
{
  let foreignRules = false
  // outermost first, because rg lets a later file win
  const parentRules: string[] = []
  for (let dir = folder; ; dir = dirname(dir))
  {
    if (existsSync(join(dir, '.git')))
    {
      return { inRepository: true, ignoreArgs: [] }
    }
    const inProject = isPathInsideProject(project, dir)
    foreignRules ||= !inProject && existsSync(join(dir, '.gitignore'))
    if (dir !== folder)
    {
      const names = [...(inProject ? ['.gitignore'] : []), '.ignore']
      const paths = names.map((name) => join(dir, name))
      parentRules.unshift(...paths.filter((path) => existsSync(path)))
    }
    if (dirname(dir) === dir) break
  }
  const parentArgs = parentRules.map((path) => `--ignore-file=${path}`)
  return {
    inRepository: false,
    ignoreArgs: [
      '--no-require-git',
      ...(foreignRules ? ['--no-ignore-parent', ...parentArgs] : []),
    ],
  }
}

// resolve raw tool path into what rg searches and the folder it runs in
export async function resolveRgSearchTarget(
  rawPath?: string,
  cwd = getCwd(),
  allowOutsideWorkspace = false
): Promise<RgSearchTarget>
{
  const allowed = await checkWorkspacePath(cwd, rawPath, allowOutsideWorkspace)
  const path = allowed.path
  if (!allowed.ok)
  {
    return {
      searchPath: path,
      cwd,
      isProjectPath: false,
      globPrefix: '',
      roots: [],
      inRepository: false,
      ignoreArgs: [],
      error: allowed.error,
    }
  }

  const folder = await realFolder(path)
  if (!isPathInsideProject(cwd, path))
  {
    // rg compares globs w/ the real folder it runs in, so a linked folder is
    // searched by its real path; a file is searched from its parent
    const runIn = folder ?? (await realFolder(dirname(path))) ?? cwd
    return {
      searchPath: folder ?? path,
      cwd: runIn,
      isProjectPath: false,
      globPrefix: '',
      roots: [path, runIn],
      folder,
      ...(folder
        ? ignoreRules(folder, folder)
        : { inRepository: false, ignoreArgs: [] }),
    }
  }

  const realCwd = (await realFolder(cwd)) ?? cwd
  const projectPath = formatProjectPath(cwd, path)
  return {
    // callers also pass '--' before the path; the ./ prefix keeps a dash-led
    // name from reading as an rg flag even if that separator is ever dropped
    searchPath: projectPath.startsWith('-') ? `./${projectPath}` : projectPath,
    cwd,
    isProjectPath: true,
    globPrefix: projectPath === '.' ? '' : projectPath,
    roots: [cwd, realCwd],
    folder,
    ...(folder
      ? ignoreRules(
          folder,
          isPathInsideProject(realCwd, folder) ? realCwd : folder
        )
      : { inRepository: false, ignoreArgs: [] }),
  }
}

// which files rg looks at: hidden ones but no git internals. callers add it
// after any user glob because a later rg glob wins
export function rgScopeArgs(target: RgSearchTarget): string[]
{
  return [
    '--hidden',
    '--no-ignore-messages',
    ...target.ignoreArgs,
    '--glob',
    '!.git',
  ]
}

// how a glob reaches rg
interface GlobPlan
{
  args: string[]
  // a positive --glob beats .gitignore, so its results need a second check
  overridesIgnore: boolean
}

// a glob w/ a slash starts at the searched folder, but one that repeats that
// folder's path works too, so rg gets both forms
function anchoredGlobs(pattern: string, target: RgSearchTarget): string[]
{
  const root = target.roots.find((dir) => pattern.startsWith(`${dir}/`))
  if (root) return [pattern.slice(root.length)]
  const glob = pattern.replace(/^(?:\.\/+)+/, '/')
  if (!glob.includes('/') || !target.globPrefix) return [glob]
  const prefix = target.globPrefix.replace(/[\\*?[\]{}]/g, '\\$&')
  return [glob, `/${prefix}/${glob.replace(/^\/+/, '')}`]
}

// an escaped character or a [...] class; the text between them is literal
const GLOB_TOKEN_RE = /(\\[\s\S]|\[[!^]?\]?[^\]]*\])/
// 2^4 spellings at most; later classes keep their glob meaning
const MAX_BRACKET_VARIANTS = 16

function escapeBrackets(text: string): string
{
  return text.replace(/[[\]]/g, '\\$&')
}

// check whether every unescaped [...] is closed w/ valid ranges in ripgrep's
// globset; invalid ones (unclosed '[' or '[user-id]') use the escaped form only
function hasValidBracketClasses(glob: string): boolean
{
  for (let i = 0; i < glob.length;)
  {
    if (glob[i] === '\\')
    {
      i += 2
      continue
    }
    if (glob[i] !== '[')
    {
      i++
      continue
    }
    i++
    if (glob[i] === '!' || glob[i] === '^') i++
    let first = true
    let prev: number | undefined
    let closed = false
    while (i < glob.length)
    {
      const cp = glob.codePointAt(i)!
      const step = cp > 0xffff ? 2 : 1
      if (!first && cp === 0x5d)
      {
        closed = true
        i += step
        break
      }
      first = false
      if (
        cp === 0x2d &&
        prev !== undefined &&
        i + 1 < glob.length &&
        glob[i + 1] !== ']'
      )
      {
        const next = glob.codePointAt(i + 1)!
        if (prev > next) return false
        i += 1 + (next > 0xffff ? 2 : 1)
        continue
      }
      prev = cp
      i += step
    }
    if (!closed) return false
  }
  return true
}

// each [...] may be a class or part of a real name such as app/[id]/page.tsx,
// so both spellings are tried
function bracketVariants(glob: string): string[]
{
  let variants = ['']
  for (const [index, part] of glob.split(GLOB_TOKEN_RE).entries())
  {
    let spellings = [part]
    if (index % 2 === 0) spellings = [escapeBrackets(part)]
    else if (part.startsWith('['))
    {
      const escaped = escapeBrackets(part)
      if (!hasValidBracketClasses(part)) spellings = [escaped]
      else if (variants.length < MAX_BRACKET_VARIANTS)
        spellings = [part, escaped]
    }
    variants = variants.flatMap((start) =>
      spellings.map((spelling) => start + spelling)
    )
  }
  return variants
}

function hasNonAscii(text: string): boolean
{
  for (let i = 0; i < text.length; i++)
  {
    if (text.charCodeAt(i) > 0x7f) return true
  }
  return false
}

// macOS APFS stores decomposed names while models pass composed text, so
// non-ASCII globs match either normalization form
function unicodeVariants(glob: string): string[]
{
  if (!hasNonAscii(glob)) return [glob]
  // a class stays as typed: decomposing `[à-ÿ]` changes its range
  const parts = glob.split(GLOB_TOKEN_RE)
  const normalized = (form: 'NFC' | 'NFD') =>
    parts
      .map((part, index) => (index % 2 === 0 ? part.normalize(form) : part))
      .join('')
  return [...new Set([glob, normalized('NFC'), normalized('NFD')])]
}

function escapeLeadingHash(glob: string): string
{
  return glob.startsWith('#') ? `\\${glob}` : glob
}

function expandGlobs(globs: readonly string[]): string[]
{
  const expanded = globs.flatMap((glob) =>
    bracketVariants(glob).flatMap(unicodeVariants).map(escapeLeadingHash)
  )
  return [...new Set(expanded)]
}

// a glob that only names files becomes an rg file type, which leaves
// .gitignore in force; one w/ a folder has to override it
export function planGlob(pattern: string, target: RgSearchTarget): GlobPlan
{
  if (pattern.startsWith('!'))
  {
    return {
      args: expandGlobs(anchoredGlobs(pattern.slice(1), target)).map(
        (glob) => `--glob=!${glob}`
      ),
      overridesIgnore: false,
    }
  }
  const globs = anchoredGlobs(pattern, target)
  // rg trims trailing spaces on --glob but not on a type
  const name = /^(?:\/?(?:\*\*\/)+)?([^!/:\\][^/:\\]*)$/.exec(
    globs[0]!.replace(/ +$/, '')
  )?.[1]
  if (name)
  {
    const typeGlob = name === '**' ? '*' : name
    const typeArgs = expandGlobs([typeGlob]).map(
      (glob) => `--type-add=coral:${glob}`
    )
    return {
      args: [...typeArgs, '--type=coral'],
      overridesIgnore: false,
    }
  }
  return {
    args: expandGlobs(globs).map((glob) => `--glob=${glob}`),
    overridesIgnore: true,
  }
}

const RG_TIMEOUT = 15_000
// retained match text; a run past it keeps counting but stops buffering
const RG_MAX_RETAINED_CHARS = 5 * 1024 * 1024
const RG_MAX_STDERR_CHARS = 64 * 1024
// unreadable paths & skipped tracked files named in a note
const MAX_NOTE_ITEMS = 3
const GIT_FILE_LIST_MAX_BUFFER = 16 * 1024 * 1024

// no-match sentinels for caller comparisons
export const NO_MATCHES_MESSAGE = 'No matches found.'
export const NO_MATCHING_FILES_MESSAGE = 'No matching files found.'

interface RipgrepOptions
{
  target: RgSearchTarget
  // set when a glob in args beats the ignore rules
  overridesIgnore: boolean
  // grep emits NUL-separated fields with byte columns, glob emits paths
  matchWindows?: boolean
  // abort kills the rg child so a cancelled run doesn't keep scanning
  signal?: AbortSignal
  // output lines shown before the Showing-N-of-M note
  maxItems: number
  // what those lines are called in the note
  label: string
}

interface RipgrepRun
{
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
  timedOut: boolean
  error?: NodeJS.ErrnoException
}

// where rg stdout goes; end runs once after the last append
interface OutputSink
{
  append(chunk: Buffer): void
  end(): void
}

interface TextSink
{
  append(text: string): unknown
  end?(): void
}

// file listings can decode immediately, but grep needs the original offsets
function decodedSink(sink: TextSink): OutputSink
{
  const decoder = new StringDecoder('utf8')
  return {
    append: (chunk) => sink.append(decoder.write(chunk)),
    end()
    {
      sink.append(decoder.end())
      sink.end?.()
    },
  }
}

// hand whole lines of streamed text to a callback
class LineSink implements TextSink
{
  private rest = ''

  constructor(private readonly onLine: (line: string) => void)
  {}

  append(text: string): void
  {
    const lines = (this.rest + text).split('\n')
    this.rest = lines.pop()!
    for (const line of lines) this.onLine(line)
  }

  end(): void
  {
    if (this.rest) this.onLine(this.rest)
    this.rest = ''
  }
}

// stream rg stdout into the sink so memory holds only what is kept
function runRipgrep(
  args: string[],
  sink: OutputSink,
  options: { cwd: string; signal?: AbortSignal }
): Promise<RipgrepRun>
{
  return new Promise((resolve) =>
  {
    const stderr = new BoundedOutput(RG_MAX_STDERR_CHARS)
    let timedOut = false
    let child: ChildProcess
    try
    {
      // a user's ripgreprc could recolor, reshape, or widen the search
      child = spawn('rg', ['--no-config', ...args], {
        cwd: options.cwd,
        env: childProcessEnv(),
        signal: options.signal,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    catch (error)
    {
      resolve({
        code: null,
        signal: null,
        stderr: '',
        timedOut,
        error: error as Error,
      })
      return
    }
    const timer = setTimeout(() =>
    {
      timedOut = true
      child.kill()
    }, RG_TIMEOUT)
    child.stdout!.on('data', (chunk: Buffer) => sink.append(chunk))
    const flushStderr = stderr.capture(child.stderr!)
    let settled = false
    const settle = (
      code: number | null,
      signal: NodeJS.Signals | null,
      error?: NodeJS.ErrnoException
    ) =>
    {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sink.end()
      flushStderr()
      resolve({ code, signal, stderr: stderr.toString(), timedOut, error })
    }
    child.once('error', (error) => settle(null, null, error))
    child.once('close', (code, signal) => settle(code, signal))
  })
}

// why a run has no usable output; exit 1 (no match) & exit 2 (an error, maybe
// after results) are left to the caller
function runFailure(run: RipgrepRun): string | undefined
{
  if (run.error?.code === 'ENOENT')
  {
    return 'ripgrep (rg) is not installed. Install it: https://github.com/BurntSushi/ripgrep#installation'
  }
  if (run.error) return toErrorMessage(run.error)
  if (run.timedOut) return `rg timed out after ${RG_TIMEOUT} ms`
  if (run.signal) return exitMessage(run)
  if (run.code === null || run.code > 2) return exitMessage(run)
  return undefined
}

function exitMessage(run: RipgrepRun): string
{
  const stderr = run.stderr.trim()
  if (run.signal)
  {
    return stderr
      ? `rg killed by ${run.signal}\n${stderr}`
      : `rg killed by ${run.signal}`
  }
  return stderr || `rg exited with code ${String(run.code)}`
}

function plainPath(path: string): string
{
  return path.startsWith('./') ? path.slice(2) : path
}

interface SearchedFiles
{
  files: Set<string>
  // directories holding at least one searched file, for vanish races
  dirs: Set<string>
  // paths rg already failed to read while honoring ignore rules
  errorPaths: Set<string>
  error?: string
}

// extract the path from an rg OS error line, else undefined
function rgIoErrorPath(line: string): string | undefined
{
  const ioOp = /^rg: (.+?): IO error for operation on .+\(os error \d+\)$/.exec(
    line
  )
  if (ioOp) return plainPath(ioOp[1]!)
  const osErr = /^rg: (.+): [^:]+ \(os error \d+\)$/.exec(line)
  return osErr ? plainPath(osErr[1]!) : undefined
}

function addParentDirs(dirs: Set<string>, file: string): void
{
  let slash = file.lastIndexOf('/')
  while (slash > 0)
  {
    const dir = file.slice(0, slash)
    if (dirs.has(dir)) return
    dirs.add(dir)
    slash = dir.lastIndexOf('/')
  }
}

// the files rg reads when no glob overrides the ignore rules
async function listSearchedFiles(
  target: RgSearchTarget,
  signal?: AbortSignal
): Promise<SearchedFiles>
{
  const files = new Set<string>()
  const dirs = new Set<string>()
  const run = await runRipgrep(
    ['--files', ...rgScopeArgs(target), '--', target.searchPath],
    decodedSink(
      new LineSink((line) =>
      {
        const file = plainPath(line)
        files.add(file)
        addParentDirs(dirs, file)
      })
    ),
    { cwd: target.cwd, signal }
  )
  const errorPaths = new Set<string>()
  for (const line of run.stderr.split('\n'))
  {
    const path = rgIoErrorPath(line)
    if (path) errorPaths.add(path)
  }
  return { files, dirs, errorPaths, error: runFailure(run) }
}

// drop OS errors from ignored paths that a positive --glob forced rg to enter
function filterIgnoredErrors(stderr: string, listing: SearchedFiles): string
{
  return stderr
    .split('\n')
    .filter((line) =>
    {
      if (!line) return false
      const path = rgIoErrorPath(line)
      if (!path) return true
      return (
        listing.errorPaths.has(path) ||
        listing.files.has(path) ||
        listing.dirs.has(path)
      )
    })
    .join('\n')
}

// rg's notices about binary files carry no NUL after the path
const BINARY_NOTICE =
  /: (?:binary file matches|WARNING: stopped searching binary file)/

function resultSink(
  page: ItemPage,
  matchWindows: boolean,
  files?: Set<string>
): OutputSink
{
  if (!matchWindows && !files) return decodedSink(page)

  const emit = (line: string, path?: string) =>
  {
    if (path === undefined)
    {
      const end = line.search(BINARY_NOTICE)
      path = end === -1 ? line : line.slice(0, end)
    }
    if (!files || files.has(plainPath(path))) page.append(`${line}\n`)
  }
  return matchWindows ? new GrepStream(emit) : decodedSink(new LineSink(emit))
}

// tracked files that git's own ignore rules match, relative to the folder; a
// failed lookup only costs the note
async function trackedIgnoredFiles(
  target: RgSearchTarget,
  signal?: AbortSignal
): Promise<string[]>
{
  if (!target.folder || !target.inRepository) return []
  try
  {
    const { output, error } = await runGitCommand(
      ['ls-files', '-ci', '--exclude-standard', '-z'],
      target.folder,
      { maxBuffer: GIT_FILE_LIST_MAX_BUFFER, signal, namesOnly: true }
    )
    return error ? [] : [...new Set(output.split('\0').filter(Boolean))]
  }
  catch
  {
    return []
  }
}

// name the tracked files rg skipped, since git & search_code do count them
async function skippedTrackedNote(
  target: RgSearchTarget,
  tracked: string[],
  searched: Set<string>
): Promise<string>
{
  const base = target.searchPath.replace(/\/$/, '')
  const candidates = tracked
    .map((file) => ({
      path: base === '.' ? file : plainPath(`${base}/${file}`),
      absolutePath: join(target.folder!, file),
    }))
    .filter(({ path }) => !searched.has(path))
  // rg never reads links, & a deleted file is still in the index
  const infos = await Promise.all(
    candidates.map(({ absolutePath }) =>
      lstat(absolutePath).catch(() => undefined)
    )
  )
  const skipped = candidates.filter((_, index) => infos[index]?.isFile())
  if (skipped.length === 0) return ''
  const names = skipped.slice(0, MAX_NOTE_ITEMS).map(({ path }) => path)
  if (skipped.length > names.length) names.push('...')
  const subject =
    skipped.length === 1
      ? '1 tracked file matches ignore rules and was'
      : `${skipped.length} tracked files match ignore rules and were`
  return `(${subject} not searched: ${names.join(', ')}; pass a file as path to search it)`
}

function unreadableNote(stderr: string): string
{
  const lines = stderr.split('\n').filter(Boolean)
  const more = lines.length - MAX_NOTE_ITEMS
  const shown = lines.slice(0, MAX_NOTE_ITEMS).join('; ')
  return `(Results are incomplete: ${shown}${more > 0 ? `; ${more} more` : ''})`
}

// execute ripgrep with shared error handling and a streamed item page
export async function execRipgrep(
  args: string[],
  noMatchMessage: string,
  options: RipgrepOptions
): Promise<ToolResult>
{
  const { target, signal } = options
  const page = new ItemPage(
    options.maxItems,
    options.label,
    RG_MAX_RETAINED_CHARS
  )
  const trackedIgnored = trackedIgnoredFiles(target, signal)
  let listing: SearchedFiles | undefined
  if (options.overridesIgnore)
  {
    listing = await listSearchedFiles(target, signal)
    if (listing.error) return { output: '', error: listing.error }
  }
  const run = await runRipgrep(
    args,
    resultSink(page, options.matchWindows === true, listing?.files),
    { cwd: target.cwd, signal }
  )
  const failure = runFailure(run)
  if (failure) return { output: '', error: failure }

  // exit code 2 is a pattern or path error, or a search that finished but
  // could not read some paths; ignore OS errors from gitignored paths only
  const found = page.finish()
  const stderr =
    run.code === 2 && listing
      ? filterIgnoredErrors(run.stderr, listing)
      : run.stderr
  const hasError =
    run.code === 2 && (!listing || !run.stderr.trim() || Boolean(stderr))
  if (hasError && !found)
  {
    return { output: '', error: exitMessage({ ...run, stderr }) }
  }

  const parts = [found || noMatchMessage]
  if (hasError) parts.push(unreadableNote(stderr))
  const tracked = await trackedIgnored
  if (tracked.length > 0)
  {
    const searched =
      listing?.files ?? (await listSearchedFiles(target, signal)).files
    parts.push(await skippedTrackedNote(target, tracked, searched))
  }
  return { output: parts.filter(Boolean).join('\n\n') }
}
