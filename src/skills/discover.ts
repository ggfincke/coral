// src/skills/discover.ts
// discover skill packages, format the prompt catalog, and load confined files

import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { ellipsize, truncateUtf8 } from '../utils/ellipsize.js'
import {
  readRegularFileSync,
  TEXT_FILE_READ_LIMIT_BYTES,
} from '../utils/file-read.js'
import { isPathInsideProject } from '../utils/path-containment.js'
import { truncateToLineBoundary } from '../utils/truncate-output.js'
import { flattenUntrustedText } from '../utils/untrusted-text.js'
import { parseSkillFrontmatter } from './parse.js'
import {
  canonicalSkillName,
  compareSkillText,
  SkillIndex,
  type SkillCollision,
  type SkillRecord,
  type SkillSource,
  type SkippedSkill,
} from './types.js'

export { EMPTY_SKILL_INDEX, SkillIndex } from './types.js'
export type {
  SkillCollision,
  SkillRecord,
  SkillSource,
  SkippedSkill,
} from './types.js'

// local prompts trim further; hosted prompts carry the whole loaded body
export const USER_INSTRUCTIONS_READ_LIMIT_BYTES = 32_768
export const USER_INSTRUCTIONS_TRUNCATED_MARKER =
  '\n... (AGENTS_HOME/AGENTS.md truncated)'
export const LOCAL_USER_INSTRUCTIONS_TRUNCATED_MARKER =
  '\n... (AGENTS_HOME/AGENTS.local.md truncated)'
const CATALOG_DESCRIPTION_MAX_CHARS = 400

export const PERSONAL_SKILLS_HINT =
  'Personal skills live in AGENTS_HOME/skills (default ~/.agents/skills). Install with ggfincke-skills: python3 scripts/sync-skills.py --target agents  or  make sync'

export interface DiscoverSkillsOptions
{
  cwd: string
  agentsHome: string
}

// personal standing rules; prompt assembly picks one body per model
export interface UserInstructions
{
  // AGENTS_HOME/AGENTS.md, or '' when missing, blank, or unreadable
  regular: string
  // AGENTS_HOME/AGENTS.local.md, which replaces `regular` for Ollama models
  local?: string
  // why an AGENTS.local.md that exists was not loaded; absent when missing
  localIssue?: 'empty' | 'unreadable'
}

export type SkillLoadResult =
  { ok: true; content: string } | { ok: false; error: string }

interface SkillRoot
{
  source: SkillSource
  dir: string
  confinePackages: boolean
}

function resolveDirectory(path: string): string | null
{
  try
  {
    const real = realpathSync(path)
    return statSync(real).isDirectory() ? real : null
  }
  catch
  {
    return null
  }
}

// personal packages may point elsewhere; project roots and packages stay in the checkout
function skillRoots(options: DiscoverSkillsOptions): SkillRoot[]
{
  const roots: SkillRoot[] = []
  const user = resolveDirectory(join(options.agentsHome, 'skills'))
  if (user)
  {
    roots.push({ source: 'user', dir: user, confinePackages: false })
  }

  const checkout = resolveDirectory(options.cwd)
  if (!checkout) return roots
  for (const candidate of [
    {
      source: 'project-coral' as const,
      path: join(options.cwd, '.coral', 'skills'),
    },
    {
      source: 'project-agents' as const,
      path: join(options.cwd, '.agents', 'skills'),
    },
  ])
  {
    const dir = resolveDirectory(candidate.path)
    // launching from AGENTS_HOME's parent makes a project root the personal
    // root; scan it once so it does not collide with itself
    if (
      dir &&
      isPathInsideProject(checkout, dir) &&
      !roots.some((root) => root.dir === dir)
    )
    {
      roots.push({ source: candidate.source, dir, confinePackages: true })
    }
  }
  return roots
}

// realpath, confinement, no-follow open, and inode checks come from the
// shared reader; any failure or an oversized file reads as unavailable
function readConfinedRegularFile(
  root: string,
  segments: readonly string[]
): string | null
{
  try
  {
    const read = readRegularFileSync(
      resolve(root, ...segments),
      TEXT_FILE_READ_LIMIT_BYTES,
      root
    )
    if (read.truncated) return null
    return read.bytes.toString('utf-8')
  }
  catch
  {
    return null
  }
}

// a folder that cannot be searched counts as a package that failed to load
function hasSkillFile(packageRoot: string): boolean
{
  try
  {
    const path = join(packageRoot, 'SKILL.md')
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined
  }
  catch
  {
    return true
  }
}

// the package's record, or why it was skipped; null for a folder that holds
// no SKILL.md & so was never meant as a package
function recordFromPackage(
  packageDir: string,
  root: SkillRoot
): SkillRecord | { reason: string } | null
{
  const packageRoot = resolveDirectory(packageDir)
  if (!packageRoot)
  {
    return existsSync(packageDir)
      ? null
      : { reason: 'broken or unreadable link' }
  }
  if (root.confinePackages && !isPathInsideProject(root.dir, packageRoot))
  {
    return { reason: 'links outside the project skill folder' }
  }
  const content = readConfinedRegularFile(packageRoot, ['SKILL.md'])
  if (content === null)
  {
    return hasSkillFile(packageRoot)
      ? { reason: 'SKILL.md is unreadable, unsafe, or larger than 1 MiB' }
      : null
  }
  const parsed = parseSkillFrontmatter(content)
  if (!parsed.ok) return { reason: parsed.reason }
  return { ...parsed.frontmatter, source: root.source, root: packageRoot }
}

// roots arrive in precedence order; lexical package order is the stable tie-breaker
export function discoverSkills(options: DiscoverSkillsOptions): SkillIndex
{
  const winners = new Map<string, SkillRecord>()
  const rejected = new Map<string, SkillRecord[]>()
  const skipped: SkippedSkill[] = []

  for (const root of skillRoots(options))
  {
    let entries: string[]
    try
    {
      entries = readdirSync(root.dir, { withFileTypes: true })
        .filter(
          (entry) =>
            !entry.name.startsWith('.') &&
            (entry.isDirectory() || entry.isSymbolicLink())
        )
        .map((entry) => entry.name)
        .sort(compareSkillText)
    }
    catch
    {
      continue
    }

    for (const entry of entries)
    {
      const path = join(root.dir, entry)
      const record = recordFromPackage(path, root)
      if (!record) continue
      if ('reason' in record)
      {
        skipped.push({ source: root.source, path, reason: record.reason })
        continue
      }
      const key = canonicalSkillName(record.name)
      if (!winners.has(key)) winners.set(key, record)
      else
      {
        const records = rejected.get(key) ?? []
        records.push(record)
        rejected.set(key, records)
      }
    }
  }

  const records = [...winners.values()].sort((left, right) =>
    compareSkillText(
      canonicalSkillName(left.name),
      canonicalSkillName(right.name)
    )
  )
  const collisions: SkillCollision[] = [...rejected.entries()]
    .map(([canonicalName, records]) => ({
      canonicalName,
      winner: winners.get(canonicalName)!,
      rejected: records,
    }))
    .sort((left, right) =>
      compareSkillText(left.canonicalName, right.canonicalName)
    )
  return new SkillIndex(records, collisions, skipped)
}

const DISPLAY_NAME_MAX = 128
const DISPLAY_SOURCE_MAX = 32
const DISPLAY_ROOT_MAX = 240
const DISPLAY_DESCRIPTION_MAX = 240

export interface SkillDisplayFields
{
  name: string
  source: string
  root: string
  description: string
}

// single-line fields shared by `coral skills` & `/skills`; hidden controls
// show escaped like every other one-row display of untrusted text
export function skillDisplayFields(record: SkillRecord): SkillDisplayFields
{
  const field = (value: string, max: number): string =>
    ellipsize(flattenUntrustedText(value), max)
  return {
    name: field(record.name, DISPLAY_NAME_MAX),
    source: field(record.source, DISPLAY_SOURCE_MAX),
    root: field(record.root, DISPLAY_ROOT_MAX),
    description: field(record.description, DISPLAY_DESCRIPTION_MAX),
  }
}

// one line per skipped package, for the same two surfaces
export function formatSkippedSkill(skipped: SkippedSkill): string
{
  const path = ellipsize(flattenUntrustedText(skipped.path), DISPLAY_ROOT_MAX)
  const reason = ellipsize(
    flattenUntrustedText(skipped.reason),
    DISPLAY_DESCRIPTION_MAX
  )
  return `skipped: ${path}  ${skipped.source}  ${reason}`
}

export interface FormatSkillCatalogOptions
{
  maxBytes?: number
  // 0 lists names only
  descriptionMaxChars?: number
}

export function formatSkillCatalog(
  index: SkillIndex,
  options: FormatSkillCatalogOptions = {}
): string
{
  const descriptionMaxChars = Math.max(
    0,
    Math.floor(options.descriptionMaxChars ?? CATALOG_DESCRIPTION_MAX_CHARS)
  )
  const formatRecord = (record: SkillRecord): string =>
  {
    const description = ellipsize(
      record.description.replace(/\s+/g, ' ').trim(),
      descriptionMaxChars
    )
    // repository-supplied packages are tagged so they never read as the
    // user's own instructions
    const origin = record.source === 'user' ? '' : ' (project)'
    const label = `- **${record.name}**${origin}`
    return descriptionMaxChars === 0 ? label : `${label}: ${description}`
  }
  // a names-only list is what the marker points to, so it has no next step;
  // "?" can never be a skill name, so the call always lists instead of loading
  const omittedMarker = (omitted: number): string =>
    `- ... ${omitted} more skills omitted` +
    (descriptionMaxChars === 0
      ? ''
      : '; call the skill tool with an unknown name such as "?" to list all')
  // personal skills come first, so a repository's can never crowd them out
  const records = [
    ...index.records.filter((record) => record.source === 'user'),
    ...index.records.filter((record) => record.source !== 'user'),
  ]

  if (options.maxBytes === undefined)
  {
    return records.map(formatRecord).join('\n')
  }
  const maxBytes = Math.max(0, Math.floor(options.maxBytes))
  const fits = (value: string): boolean =>
    Buffer.byteLength(value, 'utf-8') <= maxBytes

  const kept: string[] = []
  for (const record of records)
  {
    const line = formatRecord(record)
    const next = [...kept, line]
    const omitted = index.size - next.length
    const candidate = [
      ...next,
      ...(omitted > 0 ? [omittedMarker(omitted)] : []),
    ].join('\n')
    if (!fits(candidate)) break
    kept.push(line)
  }

  if (kept.length === index.size) return kept.join('\n')
  const omitted = index.size - kept.length
  const marker = omittedMarker(omitted)
  const prefix = kept.length > 0 ? `${kept.join('\n')}\n` : ''
  const markerBytes = Math.max(maxBytes - Buffer.byteLength(prefix, 'utf-8'), 0)
  return `${prefix}${truncateUtf8(marker, markerBytes)}`
}

// '' when the file holds only whitespace; throws when it cannot be read
function readInstructionsFile(path: string, truncatedMarker: string): string
{
  const read = readRegularFileSync(path, USER_INSTRUCTIONS_READ_LIMIT_BYTES)
  if (!read.truncated)
  {
    const content = read.bytes.toString('utf-8')
    return content.trim() ? content : ''
  }
  // leave a partial trailing UTF-8 code point out of the retained prefix, &
  // stand in for the unread rest so the prefix also ends at a line break
  const prefix = new StringDecoder('utf8').write(read.bytes)
  const { head } = truncateToLineBoundary(`${prefix}…`, prefix.length)
  return head.trim() ? `${head}${truncatedMarker}` : ''
}

function loadRegularInstructions(agentsHome: string): string
{
  try
  {
    return readInstructionsFile(
      join(agentsHome, 'AGENTS.md'),
      USER_INSTRUCTIONS_TRUNCATED_MARKER
    )
  }
  catch
  {
    return ''
  }
}

// only a missing file is silent; lstat sees a dangling link as present
function loadLocalInstructions(
  agentsHome: string
): Pick<UserInstructions, 'local' | 'localIssue'>
{
  const path = join(agentsHome, 'AGENTS.local.md')
  try
  {
    if (!lstatSync(path, { throwIfNoEntry: false })) return {}
    const local = readInstructionsFile(
      path,
      LOCAL_USER_INSTRUCTIONS_TRUNCATED_MARKER
    )
    return local ? { local } : { localIssue: 'empty' }
  }
  catch
  {
    return { localIssue: 'unreadable' }
  }
}

export function loadUserInstructions(agentsHome: string): UserInstructions
{
  return {
    regular: loadRegularInstructions(agentsHome),
    ...loadLocalInstructions(agentsHome),
  }
}

function relativeSkillSegments(file: string): string[] | null
{
  const trimmed = file.trim()
  if (!trimmed || isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) return null
  const normalized = trimmed.replace(/\\/g, '/')
  if (normalized.startsWith('/')) return null
  const parts = normalized.split('/').filter((part) => part !== '.')
  if (parts.length === 0) return null
  if (parts.some((part) => part === '..' || part === '')) return null
  return parts
}

function isAllowedSkillFile(segments: readonly string[]): boolean
{
  return (
    (segments.length === 1 && segments[0] === 'SKILL.md') ||
    (segments.length > 1 && segments[0] === 'references')
  )
}

// load only the package body or references; scripts are never readable here
export function loadSkillFile(
  record: SkillRecord,
  file = 'SKILL.md'
): SkillLoadResult
{
  const segments = relativeSkillSegments(file)
  if (!segments)
  {
    return {
      ok: false,
      error: 'skill file must be a relative path inside the skill package',
    }
  }
  if (!isAllowedSkillFile(segments))
  {
    return {
      ok: false,
      error: 'skill file must be SKILL.md or a file under references/',
    }
  }

  const root = resolveDirectory(record.root)
  if (!root || root !== record.root)
  {
    return { ok: false, error: `skill package is unreadable: ${record.root}` }
  }
  let content: string | null
  if (segments[0] === 'references')
  {
    const referencesRoot = resolveDirectory(join(root, 'references'))
    if (!referencesRoot || referencesRoot !== join(root, 'references'))
    {
      return {
        ok: false,
        error: 'skill references directory is missing or unsafe',
      }
    }
    content = readConfinedRegularFile(referencesRoot, segments.slice(1))
  }
  else
  {
    content = readConfinedRegularFile(root, segments)
  }
  if (content !== null) return { ok: true, content }
  return {
    ok: false,
    error: `skill file is missing, unsafe, non-regular, or exceeds ${TEXT_FILE_READ_LIMIT_BYTES} bytes: ${segments.join('/')}`,
  }
}
