// src/retrieval/files.ts
// project file discovery for semantic indexing

import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  iterateProjectFiles,
  type ProjectFile,
} from '../shared/project-files.js'
import { isLikelyTextPath } from '../shared/text-paths.js'
import {
  openRegularFile,
  readOpenedFile,
  type OpenedRegularFile,
} from '../utils/file-read.js'
import { MAX_PROJECT_FILES, type SourceFile } from './types.js'

const MAX_INDEXABLE_FILE_BYTES = 512 * 1024
const TEXT_SAMPLE_BYTES = 4_096
const RETRIEVAL_IGNORED_ENTRIES = ['.coral', '.coral-retrieval']

export type ProjectFileStat = Pick<
  ProjectFile,
  'path' | 'size' | 'mtimeMs' | 'ctimeMs'
>

export interface CollectedFiles
{
  changed: SourceFile[]
  unchangedPaths: string[]
  // text files left out: unreadable, too large, or UTF-16; deletes are omitted
  skippedPaths: string[]
  // set when at least one more text file exists past the project-file limit
  truncated: boolean
}

export interface RevalidatedSourceStat
{
  size: number
  mtimeMs: number
  ctimeMs: number
}

function isMissingFile(error: unknown): boolean
{
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function isProbablyText(buffer: Buffer): boolean
{
  if (buffer.length === 0) return false
  if (buffer.includes(0)) return false

  const sample = buffer.subarray(0, TEXT_SAMPLE_BYTES).toString('utf8')
  const replacements = sample.match(/\uFFFD/g)?.length ?? 0
  return replacements < Math.max(sample.length * 0.05, 1)
}

function hasUtf16Mark(buffer: Buffer): boolean
{
  const mark = buffer.length >= 2 ? buffer.readUInt16BE(0) : 0
  return mark === 0xfeff || mark === 0xfffe
}

// 'skipped' is text left out for its size or encoding, which is worth a
// report; binary & empty files are not
async function readSourceFile(
  cwd: string,
  fileStat: ProjectFile
): Promise<SourceFile | 'skipped' | 'not-text'>
{
  // an oversized file only needs a sample to tell text from binary
  const limit =
    fileStat.size > MAX_INDEXABLE_FILE_BYTES
      ? TEXT_SAMPLE_BYTES
      : MAX_INDEXABLE_FILE_BYTES
  const file = await openRegularFile(fileStat.absolutePath, { root: cwd })
  let read
  try
  {
    read = await readOpenedFile(file, limit)
  }
  finally
  {
    await file.handle.close()
  }
  const { bytes, truncated } = read
  if (hasUtf16Mark(bytes)) return 'skipped'
  if (!isProbablyText(bytes)) return 'not-text'
  if (truncated) return 'skipped'

  return {
    path: fileStat.path,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    ctimeMs: fileStat.ctimeMs,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    content: bytes.toString('utf8'),
  }
}

// use metadata first so current files are not read or hashed
export async function collectIndexableFiles(
  cwd: string,
  isCurrent: (file: ProjectFileStat) => boolean
): Promise<CollectedFiles>
{
  const changed: SourceFile[] = []
  const unchangedPaths: string[] = []
  const skippedPaths: string[] = []
  let truncated = false

  // stop after the project-file limit; binary content does not consume a slot
  for await (const file of iterateProjectFiles(cwd, {
    ignoredEntries: RETRIEVAL_IGNORED_ENTRIES,
    includePath: isLikelyTextPath,
  }))
  {
    const atLimit = changed.length + unchangedPaths.length >= MAX_PROJECT_FILES

    if (isCurrent(file))
    {
      truncated = atLimit
      if (atLimit) break
      unchangedPaths.push(file.path)
      continue
    }

    // one unreadable file drops out of the index instead of failing the refresh
    let source: SourceFile | 'skipped' | 'not-text'
    try
    {
      source = await readSourceFile(cwd, file)
    }
    catch (error)
    {
      // a file deleted since listing just drops out with no report
      source = isMissingFile(error) ? 'not-text' : 'skipped'
    }
    if (source === 'not-text') continue
    if (source === 'skipped')
    {
      if (!atLimit) skippedPaths.push(file.path)
      continue
    }
    // only a real text file past the limit means the index is cut
    truncated = atLimit
    if (atLimit) break
    changed.push(source)
  }

  return { changed, unchangedPaths, skippedPaths, truncated }
}

// revalidate bytes through one descriptor immediately before persistence;
// 'missing' means the file is gone, 'changed' covers every other mismatch
export async function revalidateSourceFile(
  cwd: string,
  source: SourceFile
): Promise<RevalidatedSourceStat | 'changed' | 'missing'>
{
  let file: OpenedRegularFile | undefined
  try
  {
    const path = resolve(cwd, source.path)
    // the reader follows links inside the workspace, but the index holds none
    if ((await lstat(path)).isSymbolicLink()) return 'changed'
    file = await openRegularFile(path, { root: cwd })
    const before = file.stats

    const { bytes: buffer, truncated } = await readOpenedFile(
      file,
      MAX_INDEXABLE_FILE_BYTES
    )
    if (truncated) return 'changed'
    const after = await file.handle.stat()
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      buffer.length !== after.size
    )
    {
      return 'changed'
    }

    const digest = createHash('sha256').update(buffer).digest('hex')
    if (digest !== source.sha256) return 'changed'
    return {
      size: after.size,
      mtimeMs: after.mtimeMs,
      ctimeMs: after.ctimeMs,
    }
  }
  catch (error)
  {
    return isMissingFile(error) ? 'missing' : 'changed'
  }
  finally
  {
    await file?.handle.close()
  }
}
