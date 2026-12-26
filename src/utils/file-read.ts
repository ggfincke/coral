// src/utils/file-read.ts
// bounded regular-file reads, checked overwrites, and text-file helpers

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { lstat, open, realpath, rm, type FileHandle } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { resolvePath } from '../cwd.js'
import { isPathInsideProject } from './path-containment.js'
import { formatBytes } from './bytes.js'
import { toErrorMessage } from './errors.js'

const BYTES_PER_MB = 1_048_576

export const TEXT_FILE_READ_LIMIT_BYTES = BYTES_PER_MB
const MAX_READ_RETRIES = 3
const READ_RETRY_MS = 5

// O_NONBLOCK keeps a FIFO from hanging open(); O_NOFOLLOW pins the real path
const REGULAR_FILE_OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// readable too, so the old text can be compared; no O_TRUNC, so nothing
// changes until the opened fd passes its checks
const REGULAR_FILE_WRITE_FLAGS =
  constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK

// for new files: O_EXCL & O_NOFOLLOW fail on any entry planted at the final
// component after the caller's checks; a swapped parent dir is not covered
const EXCLUSIVE_CREATE_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW

export type TextFileReadFailureReason = 'missing' | 'oversized' | 'unreadable'

export interface TextFileReadSuccess
{
  ok: true
  path: string
  content: string
  existed: boolean
  // set when invalid UTF-8 bytes were replaced w/ U+FFFD; writing content back
  // would change the file's bytes
  lossy?: true
  // set when the file begins w/ a UTF-16 LE or BE byte order mark
  utf16?: true
}

export interface TextFileReadFailure
{
  ok: false
  path: string
  reason: TextFileReadFailureReason
  message: string
  size?: number
  limit?: number
}

export type TextFileReadResult = TextFileReadSuccess | TextFileReadFailure

export interface TextFileReadOptions extends RegularFileOpenOptions
{
  cwd?: string
}

export interface RegularFileOpenOptions
{
  // when set, the file's real path must stay inside this directory's real path
  root?: string
  // bind previews & mutations to the checked target, even for identical files
  expectedTarget?: string
  signal?: AbortSignal
}

interface ReplaceOpenedFileOptions
{
  signal?: AbortSignal
  // the text the caller read: refuse if the file no longer holds it, and put it
  // back if the write fails
  original?: string
  // the error for a file that no longer holds `original`
  changedMessage?: string
}

interface OverwriteRegularFileOptions
  extends RegularFileOpenOptions, ReplaceOpenedFileOptions
  {}

/** A regular file opened by its real path; the caller closes `handle`. */
export interface OpenedRegularFile
{
  path: string
  handle: FileHandle
  stats: Stats
}

export interface BoundedBytes
{
  bytes: Buffer
  // the file held more than the limit; `bytes` is the first `limit` bytes
  truncated: boolean
}

// thrown when a path names something other than a regular file in bounds
class RegularFileError extends Error
{
  readonly code = 'EREGULARFILE'
}

// the path's real target sits outside the caller's root
class OutsideRootError extends RegularFileError
{}

export function isOutsideRootError(err: unknown): boolean
{
  return err instanceof OutsideRootError
}

function confinedTarget(target: string, realRoot: string | null): void
{
  if (realRoot !== null && !isPathInsideProject(realRoot, target))
  {
    throw new OutsideRootError(`${target} resolves outside ${realRoot}`)
  }
}

// real paths of the target & root, taken before open and again after it
interface ResolvedPaths
{
  target: string
  root: string | null
}

// the fd must still be the regular file the real path names, and the path &
// root must resolve as before, so a file or parent dir swapped mid-open fails
function checkOpenedFile(
  before: ResolvedPaths,
  after: ResolvedPaths,
  opened: Stats,
  current: Stats
): void
{
  if (before.target !== after.target || before.root !== after.root)
  {
    throw new RegularFileError(`${before.target} changed while opening`)
  }
  if (
    !opened.isFile() ||
    !current.isFile() ||
    opened.dev !== current.dev ||
    opened.ino !== current.ino
  )
  {
    throw new RegularFileError(`${before.target} is not a regular file`)
  }
}

async function resolvePaths(
  path: string,
  root: string | undefined
): Promise<ResolvedPaths>
{
  const [target, realRoot] = await Promise.all([
    realpath(path),
    root === undefined ? null : realpath(root),
  ])
  return { target, root: realRoot }
}

function resolvePathsSync(
  path: string,
  root: string | undefined
): ResolvedPaths
{
  return {
    target: realpathSync(path),
    root: root === undefined ? null : realpathSync(root),
  }
}

// shared by the read & write opens below
async function openCheckedFile(
  path: string,
  flags: number,
  options: RegularFileOpenOptions
): Promise<OpenedRegularFile>
{
  const { signal } = options
  const before = await resolvePaths(path, options.root)
  signal?.throwIfAborted()
  confinedTarget(before.target, before.root)
  if (
    options.expectedTarget !== undefined &&
    options.expectedTarget !== before.target
  )
  {
    throw new RegularFileError(`${path} changed while opening`)
  }
  const handle = await open(before.target, flags)
  try
  {
    signal?.throwIfAborted()
    const [stats, current, after] = await Promise.all([
      handle.stat(),
      lstat(before.target),
      resolvePaths(path, options.root),
    ])
    signal?.throwIfAborted()
    checkOpenedFile(before, after, stats, current)
    return { path: before.target, handle, stats }
  }
  catch (err)
  {
    await handle.close().catch(() => undefined)
    throw err
  }
}

// open a regular file by its real path w/o blocking on FIFOs; realpath runs
// before & after the no-follow open and the fd must match a fresh lstat.
// throws on any failure
export function openRegularFile(
  path: string,
  options: RegularFileOpenOptions = {}
): Promise<OpenedRegularFile>
{
  return openCheckedFile(path, REGULAR_FILE_OPEN_FLAGS, options)
}

// openRegularFile for writing an existing file in place; the caller truncates
// & writes through the handle only after these checks pass
function openRegularFileForWrite(
  path: string,
  options: RegularFileOpenOptions = {}
): Promise<OpenedRegularFile>
{
  return openCheckedFile(path, REGULAR_FILE_WRITE_FLAGS, options)
}

// start from the fstat size so small files stay small, growing toward one
// byte past the limit if a writer extends the file mid-read
function growBuffer(buffer: Buffer, length: number, maxBytes: number): Buffer
{
  const grown = Buffer.allocUnsafe(Math.min(maxBytes + 1, buffer.length * 2))
  buffer.copy(grown, 0, 0, length)
  return grown
}

function boundedResult(
  buffer: Buffer,
  length: number,
  maxBytes: number
): BoundedBytes
{
  return {
    bytes: buffer.subarray(0, Math.min(length, maxBytes)),
    truncated: length > maxBytes,
  }
}

// positional, since a failed write leaves the handle mid-file & writing on from
// there after a truncate would open a hole of zero bytes
async function writeOpenedBytes(
  handle: FileHandle,
  bytes: Buffer,
  signal?: AbortSignal
): Promise<void>
{
  let done = 0
  while (done < bytes.length)
  {
    signal?.throwIfAborted()
    const { bytesWritten } = await handle.write(
      bytes,
      done,
      bytes.length - done,
      done
    )
    if (bytesWritten === 0) throw new Error('short write')
    done += bytesWritten
  }
}

async function restoreOpenedFile(
  file: OpenedRegularFile,
  original: string
): Promise<string>
{
  try
  {
    await file.handle.truncate(0)
    await writeOpenedBytes(file.handle, Buffer.from(original, 'utf-8'))
    return 'the original contents were put back'
  }
  catch (err)
  {
    return `the original contents could not be put back: ${toErrorMessage(err)}`
  }
}

// another program may have saved since `original` was read
async function assertUnchanged(
  file: OpenedRegularFile,
  original: string,
  signal?: AbortSignal,
  changedMessage?: string
): Promise<void>
{
  const expected = Buffer.from(original, 'utf-8')
  const current = await readOpenedFile(file, expected.length, signal)
  if (current.truncated || !current.bytes.equals(expected))
  {
    throw new Error(
      changedMessage ?? 'the file changed since it was read; read it again'
    )
  }
}

// exclusively create a regular file & remove it if writing its contents fails
export async function createRegularFile(
  path: string,
  content: string,
  signal?: AbortSignal
): Promise<void>
{
  const handle = await open(path, EXCLUSIVE_CREATE_FLAGS)
  try
  {
    await writeOpenedBytes(handle, Buffer.from(content, 'utf-8'), signal)
  }
  catch (err)
  {
    try
    {
      const [opened, current] = await Promise.all([handle.stat(), lstat(path)])
      if (opened.dev === current.dev && opened.ino === current.ino)
      {
        await rm(path, { force: true })
      }
    }
    catch
    {
      // keep the original write error when cleanup fails
    }
    throw err
  }
  finally
  {
    await handle.close()
  }
}

// truncate & rewrite a file from openRegularFileForWrite, then close it; w/
// original text, verify bytes first & put them back on a post-truncate failure
async function replaceOpenedFile(
  file: OpenedRegularFile,
  content: string,
  options: ReplaceOpenedFileOptions = {}
): Promise<void>
{
  const { signal, original, changedMessage } = options
  let truncated = false
  try
  {
    if (original !== undefined)
    {
      await assertUnchanged(file, original, signal, changedMessage)
    }
    await file.handle.truncate(0)
    truncated = true
    await writeOpenedBytes(file.handle, Buffer.from(content, 'utf-8'), signal)
  }
  catch (err)
  {
    if (original === undefined || !truncated) throw err
    throw new Error(
      `${toErrorMessage(err)}; ${await restoreOpenedFile(file, original)}`,
      { cause: err }
    )
  }
  finally
  {
    await file.handle.close()
  }
}

// replace an existing file in place through its re-checked real path, so a
// link or dir swapped in after an earlier read fails instead of being followed
export async function overwriteRegularFile(
  path: string,
  content: string,
  options: OverwriteRegularFileOptions = {}
): Promise<void>
{
  const file = await openRegularFileForWrite(path, options)
  await replaceOpenedFile(file, content, options)
}

// read at most maxBytes from an opened regular file, flagging overflow
export async function readOpenedFile(
  file: OpenedRegularFile,
  maxBytes: number,
  signal?: AbortSignal
): Promise<BoundedBytes>
{
  let buffer: Buffer = Buffer.allocUnsafe(
    Math.min(maxBytes, file.stats.size) + 1
  )
  let length = 0
  while (true)
  {
    if (length === buffer.length)
    {
      if (length > maxBytes) break
      buffer = growBuffer(buffer, length, maxBytes)
    }
    const { bytesRead } = await file.handle.read(
      buffer,
      length,
      buffer.length - length,
      length
    )
    signal?.throwIfAborted()
    if (bytesRead === 0) break
    length += bytesRead
  }
  return boundedResult(buffer, length, maxBytes)
}

// sync openRegularFile + readOpenedFile for prompt assembly, w/ the same
// real-path, no-follow, regular-file & inode checks; throws on any failure.
// `path` is the real path the bytes were read from
export function readRegularFileSync(
  path: string,
  maxBytes: number,
  root?: string
): BoundedBytes & { path: string }
{
  const before = resolvePathsSync(path, root)
  confinedTarget(before.target, before.root)
  const descriptor = openSync(before.target, REGULAR_FILE_OPEN_FLAGS)
  try
  {
    const stats = fstatSync(descriptor)
    checkOpenedFile(
      before,
      resolvePathsSync(path, root),
      stats,
      lstatSync(before.target)
    )
    let buffer: Buffer = Buffer.allocUnsafe(Math.min(maxBytes, stats.size) + 1)
    let length = 0
    while (true)
    {
      if (length === buffer.length)
      {
        if (length > maxBytes) break
        buffer = growBuffer(buffer, length, maxBytes)
      }
      const count = readSync(
        descriptor,
        buffer,
        length,
        buffer.length - length,
        length
      )
      if (count === 0) break
      length += count
    }
    return { path: before.target, ...boundedResult(buffer, length, maxBytes) }
  }
  finally
  {
    closeSync(descriptor)
  }
}

function isMissing(err: unknown): boolean
{
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function oversizedFailure(path: string, size: number): TextFileReadFailure
{
  const sizeLabel = formatBytes(size)
  const limitLabel = formatBytes(TEXT_FILE_READ_LIMIT_BYTES)
  return {
    ok: false,
    path,
    reason: 'oversized',
    message: `${path} is ${sizeLabel}, exceeds ${limitLabel} read limit`,
    size,
    limit: TEXT_FILE_READ_LIMIT_BYTES,
  }
}

function unreadableFailure(path: string, err: unknown): TextFileReadFailure
{
  return {
    ok: false,
    path,
    reason: isMissing(err) ? 'missing' : 'unreadable',
    message: `Failed to read ${path}: ${toErrorMessage(err)}`,
  }
}

// a BOM is valid UTF-8 and stays in the text so writes keep it
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function hasUtf16Mark(bytes: Buffer): boolean
{
  const mark = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0
  return mark === 0xfeff || mark === 0xfffe
}

function decodeText(path: string, bytes: Buffer): TextFileReadSuccess
{
  try
  {
    return {
      ok: true,
      path,
      content: STRICT_UTF8.decode(bytes),
      existed: true,
    }
  }
  catch
  {
    return {
      ok: true,
      path,
      content: bytes.toString('utf8'),
      existed: true,
      lossy: true,
      ...(hasUtf16Mark(bytes) ? { utf16: true } : {}),
    }
  }
}

// a file saved in place is empty or cut for a moment, so read again when it is
// empty or moved; one that never settles, such as a busy log, is taken as is
async function readSettledFile(
  file: OpenedRegularFile,
  signal?: AbortSignal
): Promise<BoundedBytes>
{
  for (let attempt = 0; ; attempt++)
  {
    const before = await file.handle.stat({ bigint: true })
    const read = await readOpenedFile(file, TEXT_FILE_READ_LIMIT_BYTES, signal)
    const after = await file.handle.stat({ bigint: true })
    const settled =
      before.size === after.size &&
      before.mtimeNs === after.mtimeNs &&
      before.ctimeNs === after.ctimeNs &&
      (read.truncated || BigInt(read.bytes.length) === after.size) &&
      (attempt > 0 ||
        (after.size > 0n && BigInt(file.stats.size) === after.size))
    if (settled || attempt === MAX_READ_RETRIES) return read
    await sleep(READ_RETRY_MS, undefined, { signal })
  }
}

async function readTextFile(
  rawPath: string,
  missingAsEmpty: boolean,
  options: TextFileReadOptions = {}
): Promise<TextFileReadResult>
{
  const path = resolvePath(rawPath, options.cwd)
  const { signal } = options
  signal?.throwIfAborted()
  let file: OpenedRegularFile | undefined
  try
  {
    file = await openRegularFile(path, options)
    if (file.stats.size > TEXT_FILE_READ_LIMIT_BYTES)
    {
      return oversizedFailure(path, file.stats.size)
    }
    const read = await readSettledFile(file, signal)
    if (read.truncated)
    {
      return oversizedFailure(path, TEXT_FILE_READ_LIMIT_BYTES + 1)
    }
    return decodeText(path, read.bytes)
  }
  catch (err)
  {
    signal?.throwIfAborted()
    if (missingAsEmpty && isMissing(err))
    {
      return { ok: true, path, content: '', existed: false }
    }
    return unreadableFailure(path, err)
  }
  finally
  {
    await file?.handle.close().catch(() => undefined)
  }
}

// one-line lead for lossy text shown to the model, so it knows the U+FFFD
// marks are not in the file & the write tools will refuse it
export function formatNotUtf8Notice(path: string): string
{
  return (
    `Note: ${path} is not valid UTF-8; invalid bytes are shown as U+FFFD, ` +
    `and edit_file & write_file will refuse to change it.\n`
  )
}

export function formatPreviewSkipMessage(failure: TextFileReadFailure): string
{
  if (failure.reason === 'missing')
  {
    return 'Preview skipped: target file does not exist.'
  }

  return `Preview skipped: ${failure.message}.`
}

export function readRequiredTextFile(
  rawPath: string,
  options: TextFileReadOptions = {}
): Promise<TextFileReadResult>
{
  return readTextFile(rawPath, false, options)
}

export function readOptionalPreviousTextFile(
  rawPath: string,
  options: TextFileReadOptions = {}
): Promise<TextFileReadResult>
{
  return readTextFile(rawPath, true, options)
}
