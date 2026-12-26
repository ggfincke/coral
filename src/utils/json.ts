// src/utils/json.ts
// parse, deep-freeze, and read or write JSON

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isPlainObject } from './guards.js'
import { ensureParentDir } from './fs.js'
import { isPidAbsent } from './process-identity.js'

// the names stageTemp gives its temps: .<file>.json.<pid>.<uuid>.tmp
const TEMP_NAME = /^\..+\.json\.(\d+)\.[0-9a-f-]{36}\.tmp$/
const STALE_TEMP_MS = 24 * 60 * 60 * 1_000

// parse JSON, returning undefined on any parse error
export function tryParseJson(text: string): unknown
{
  try
  {
    return JSON.parse(text)
  }
  catch
  {
    return undefined
  }
}

// deep copy of a JSON-shaped value with every array and object frozen
export function cloneFrozenJson<T>(value: T): T
{
  if (Array.isArray(value))
  {
    return Object.freeze(value.map((item) => cloneFrozenJson(item))) as T
  }
  if (typeof value === 'object' && value !== null)
  {
    const clone = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, cloneFrozenJson(item)])
    )
    return Object.freeze(clone) as T
  }
  return value
}

// read a JSON file, returning undefined when absent, unreadable, or invalid
function readJsonFile(path: string): unknown | undefined
{
  try
  {
    return tryParseJson(readFileSync(path, 'utf-8'))
  }
  catch
  {
    return undefined
  }
}

// read a JSON file that must contain a plain object
export function readJsonObjectFile<T extends object = Record<string, unknown>>(
  path: string
): T | undefined
{
  const parsed = readJsonFile(path)
  return isPlainObject(parsed) ? (parsed as T) : undefined
}

// write Coral-private state as pretty-printed JSON inside a 0700 parent dir
export function writeJsonFile(path: string, value: unknown): void
{
  ensureParentDir(path)
  replaceJsonFile(path, value)
}

// the file a user-chosen output path ends up writing, w/ its folder created.
// missing parents get default permissions and an existing parent keeps its mode,
// since it may be a repo root. a link is followed, even to a missing file
export function resolveUserFile(path: string): string
{
  mkdirSync(dirname(path), { recursive: true })
  const target = statSync(path, { throwIfNoEntry: false })
  if (target && !target.isFile()) throw new Error(`not a regular file: ${path}`)
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path
  return target
    ? realpathSync(path)
    : resolveUserFile(resolve(realpathSync(dirname(path)), readlinkSync(path)))
}

// write a user-chosen output path as a 0600 file
export function writeUserJsonFile(path: string, value: unknown): void
{
  replaceJsonFile(resolveUserFile(path), value)
}

export interface StagedJsonFile
{
  // rename the finished temp over the target
  commit: () => void
  // drop the temp; harmless after a commit
  discard: () => void
}

// replace the file through a unique same-dir 0600 temp. exclusive temp creation
// prevents writers from colliding, while rename keeps each final value whole.
// the caller still owns any domain-level merge semantics
function replaceJsonFile(path: string, value: unknown): void
{
  const staged = stageTemp(path, value, false)
  try
  {
    staged.commit()
  }
  finally
  {
    staged.discard()
  }
}

// write & flush the replacement for a Coral-private file w/o touching the file,
// so a caller can do the slow part before it takes a lock
export function stageJsonFile(path: string, value: unknown): StagedJsonFile
{
  ensureParentDir(path)
  return stageTemp(path, value, true)
}

function stageTemp(
  path: string,
  value: unknown,
  flush: boolean
): StagedJsonFile
{
  const tmp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`
  )
  const discard = () => rmSync(tmp, { force: true })
  try
  {
    writeNewPrivateFile(tmp, JSON.stringify(value, null, 2), flush)
  }
  catch (error)
  {
    try
    {
      discard()
    }
    catch
    {
      // the write failure is the one to report
    }
    throw error
  }
  return { commit: () => renameSync(tmp, path), discard }
}

// create a 0600 file that must not exist yet. the explicit fsync matters: node
// skips the flush option of writeFileSync when it is given text & an encoding
export function writeNewPrivateFile(
  path: string,
  text: string,
  flush: boolean
): void
{
  const file = openSync(path, 'wx', 0o600)
  try
  {
    writeFileSync(file, text, 'utf-8')
    if (process.platform !== 'win32') fchmodSync(file, 0o600)
    if (flush) fsyncSync(file)
  }
  finally
  {
    closeSync(file)
  }
}

// remove temps whose writer died before its rename, since each one keeps a full
// private copy; a day of age keeps this clear of any write still running
export function removeStaleTemps(dir: string, names: readonly string[]): void
{
  for (const name of names)
  {
    const pid = TEMP_NAME.exec(name)?.[1]
    if (!pid) continue
    const path = join(dir, name)
    try
    {
      const age = Date.now() - lstatSync(path).mtimeMs
      if (age > STALE_TEMP_MS && isPidAbsent(Number(pid)))
        rmSync(path, { force: true })
    }
    catch
    {
      // cleanup is optional; another process may have removed it first
    }
  }
}
