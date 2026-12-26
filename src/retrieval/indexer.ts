// src/retrieval/indexer.ts
// project indexing and semantic search orchestration

import { resolve } from 'node:path'
import { chunkSource } from './source-chunker.js'
import { collectIndexableFiles, revalidateSourceFile } from './files.js'
import type {
  CodeChunk,
  Embedder,
  IndexedFile,
  IndexedFileStatus,
  IndexProgress,
  IndexStats,
  IndexStore,
  SearchHit,
  SourceFile,
} from './types.js'
import { CHUNKER_VERSION } from './types.js'
import { OllamaApiError } from '../ollama/errors.js'
import { PromptOverflowError } from '../types/inference.js'
import { clamp } from '../utils/clamp.js'

export const DEFAULT_LIMIT = 5
const MAX_LIMIT = 20
const EMBED_BATCH_SIZE = 16
const MAX_STALE_SOURCE_RETRIES = 2
// embedded alone to tell a refused file from a server that refuses everything
const SERVER_CHECK_TEXT = 'ok'

interface RefreshOptions
{
  force?: boolean
  onProgress?: (progress: IndexProgress) => void
}

interface RefreshRetryState
{
  attempt: number
  // chunk count of each file this refresh has stored, across retries
  committed: Map<string, number>
  // paths stale in the previous round; a second miss skips them this refresh
  previousStale: Set<string>
  // paths skipped after repeating stale, kept out of further rounds
  skippedStale: Set<string>
}

interface InFlightRefresh
{
  force: boolean
  promise: Promise<IndexStats>
}

interface PendingEmbeddingFile
{
  kind: 'embed'
  source: SourceFile
  chunks: CodeChunk[]
  embeddings: number[][]
  // set when the server refused this file's text but still embeds others
  refused?: boolean
}

type PendingFileAction =
  | PendingEmbeddingFile
  | { kind: 'touch'; source: SourceFile; expected: IndexedFileStatus }
  | { kind: 'delete'; source: SourceFile }

interface PendingChunk
{
  file: PendingEmbeddingFile
  index: number
}

export interface SearchResult
{
  hits: SearchHit[]
  // the refresh this search ran on; unset when the query was empty
  stats?: IndexStats
}

// errors that may come from the text itself. a missing model (404) or a busy
// server (429, 503) fails every file alike
function mayBlameText(error: unknown): boolean
{
  return (
    error instanceof PromptOverflowError ||
    (error instanceof OllamaApiError && ![404, 429, 503].includes(error.status))
  )
}

const inFlightRefreshes = new Map<string, InFlightRefresh>()

function clampLimit(limit: number | undefined): number
{
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT
  return clamp(Math.floor(limit), 1, MAX_LIMIT)
}

export class ProjectIndexer
{
  constructor(
    private cwd: string,
    private embedder: Embedder,
    private store: IndexStore
  )
  {
    if (embedder.space.id !== store.space.id)
    {
      throw new Error('Retrieval embedder and index store use different spaces')
    }
  }

  private refreshKey(): string
  {
    return `${resolve(this.cwd)}\0${this.embedder.space.id}`
  }

  private async embedChunks(chunks: PendingChunk[]): Promise<void>
  {
    const embeddings = await this.embedder.embed(
      chunks.map(({ file, index }) => file.chunks[index].text)
    )
    if (embeddings.length !== chunks.length)
    {
      throw new Error(
        `Embedding count mismatch for batch: expected ${chunks.length}, got ${embeddings.length}`
      )
    }
    for (const [index, chunk] of chunks.entries())
    {
      chunk.file.embeddings[chunk.index] = embeddings[index]
    }
  }

  // one text the server refuses fails its whole batch, so retry file by file &
  // mark only the refused files; when none pass, the server itself is checked
  private async embedBatch(batch: PendingChunk[]): Promise<void>
  {
    try
    {
      return await this.embedChunks(batch)
    }
    catch (error)
    {
      if (!mayBlameText(error)) throw error

      const files = [...new Set(batch.map(({ file }) => file))]
      const refused: PendingEmbeddingFile[] = []
      if (files.length === 1) refused.push(files[0]!)
      else
      {
        for (const file of files)
        {
          try
          {
            await this.embedChunks(batch.filter((chunk) => chunk.file === file))
          }
          catch (fileError)
          {
            if (!mayBlameText(fileError)) throw fileError
            refused.push(file)
          }
        }
      }
      if (refused.length === files.length)
      {
        await this.embedder.embed([SERVER_CHECK_TEXT]).catch(() =>
        {
          throw error
        })
      }
      for (const file of refused) file.refused = true
    }
  }

  private async refresh(
    projectId: number,
    options: RefreshOptions = {},
    retry?: RefreshRetryState
  ): Promise<IndexStats>
  {
    const { force = false, onProgress } = options
    const state: RefreshRetryState = retry ?? {
      attempt: 0,
      committed: new Map(),
      previousStale: new Set(),
      skippedStale: new Set(),
    }

    const snapshot = this.store.listFiles(projectId, CHUNKER_VERSION)
    // force bypasses cached state, except for files an earlier try just stored
    const known = force
      ? new Map([...snapshot].filter(([path]) => state.committed.has(path)))
      : snapshot

    // use metadata as the fast path and hash only after a mismatch
    const { changed, unchangedPaths, skippedPaths, truncated } =
      await collectIndexableFiles(this.cwd, (file) =>
      {
        if (state.skippedStale.has(file.path)) return true
        const row = known.get(file.path)
        return (
          row !== undefined &&
          row.embeddingsCurrent &&
          row.size === file.size &&
          row.mtimeMs === file.mtimeMs &&
          row.ctimeMs === file.ctimeMs
        )
      })

    const currentPaths = new Set(unchangedPaths)
    const total = changed.length
    let processed = 0
    // sources whose bytes changed before commit, and CAS losses to another writer
    const staleSourcePaths: string[] = []
    const refusedPaths: string[] = []
    let storeConflict = false
    const pendingFiles: PendingFileAction[] = []
    const batch: PendingChunk[] = []

    // report progress once per processed file
    const report = (path: string) =>
      onProgress?.({ processed: (processed += 1), total, path })

    // commit complete files in discovery order, including metadata-only work
    const drainReadyFiles = async () =>
    {
      while (pendingFiles.length > 0)
      {
        const action = pendingFiles[0]
        const { source } = action
        if (action.kind === 'embed' && action.refused)
        {
          pendingFiles.shift()
          // old rows describe other bytes, so cleanup must remove them
          currentPaths.delete(source.path)
          refusedPaths.push(source.path)
          report(source.path)
          continue
        }
        if (
          action.kind === 'embed' &&
          action.embeddings.length !== action.chunks.length
        )
        {
          return
        }
        pendingFiles.shift()

        const current = await revalidateSourceFile(this.cwd, source)
        if (current === 'missing')
        {
          // deleted mid-refresh, so cleanup removes any old rows
          currentPaths.delete(source.path)
          report(source.path)
          continue
        }
        if (current === 'changed')
        {
          staleSourcePaths.push(source.path)
          report(source.path)
          continue
        }

        let stored: boolean
        if (action.kind === 'touch')
        {
          stored = this.store.touchFile(
            projectId,
            source.path,
            current.size,
            current.mtimeMs,
            current.ctimeMs,
            action.expected
          )
        }
        else if (action.kind === 'delete')
        {
          stored = this.store.deleteFile(
            projectId,
            source.path,
            snapshot.get(source.path)
          )
        }
        else
        {
          const indexedFile: IndexedFile = {
            path: source.path,
            size: current.size,
            mtimeMs: current.mtimeMs,
            ctimeMs: current.ctimeMs,
            sha256: source.sha256,
            chunks: action.chunks.map((chunk, index) => ({
              ...chunk,
              embedding: action.embeddings[index],
            })),
          }

          // only a forced rebuild before its first commit may rebind dimensions
          const resetDimensions = force && state.committed.size === 0
          stored = this.store.upsertFile(
            projectId,
            indexedFile,
            snapshot.get(source.path),
            resetDimensions ? { resetDimensions: true } : undefined
          )
          if (stored) state.committed.set(source.path, action.chunks.length)
        }
        if (!stored) storeConflict = true
        report(source.path)
      }
    }

    // batch positions retain their file and chunk ownership until settlement
    const flushBatch = async () =>
    {
      if (batch.length > 0)
      {
        await this.embedBatch(batch)
        batch.length = 0
      }
      await drainReadyFiles()
    }

    for (const source of changed)
    {
      currentPaths.add(source.path)
      // bound metadata-only actions waiting behind an unfinished batch
      if (pendingFiles.length >= EMBED_BATCH_SIZE) await flushBatch()

      const row = known.get(source.path)
      if (row?.embeddingsCurrent && row.sha256 === source.sha256)
      {
        pendingFiles.push({ kind: 'touch', source, expected: row })
        await drainReadyFiles()
        continue
      }

      const chunks = await chunkSource(source.content, source.path)
      if (chunks.length === 0)
      {
        pendingFiles.push({ kind: 'delete', source })
        await drainReadyFiles()
        continue
      }

      const file: PendingEmbeddingFile = {
        kind: 'embed',
        source,
        chunks,
        embeddings: [],
      }
      pendingFiles.push(file)
      for (const index of chunks.keys())
      {
        if (file.refused) break
        batch.push({ file, index })
        if (batch.length === EMBED_BATCH_SIZE) await flushBatch()
      }
    }
    await flushBatch()

    const retryStale: string[] = []
    for (const path of staleSourcePaths)
    {
      if (state.previousStale.has(path)) state.skippedStale.add(path)
      else retryStale.push(path)
    }

    // after the retry budget, files still changing keep their old rows (if any)
    // and are skipped this round; only store conflicts still fail the refresh
    if (retryStale.length > 0 || storeConflict)
    {
      if (state.attempt < MAX_STALE_SOURCE_RETRIES)
      {
        return this.refresh(projectId, options, {
          attempt: state.attempt + 1,
          committed: state.committed,
          previousStale: new Set(retryStale),
          skippedStale: state.skippedStale,
        })
      }
      if (storeConflict)
      {
        throw new Error(
          'Project index changed concurrently while Coral embedded it; retry after the active indexers settle'
        )
      }
    }

    const deletedMissing = this.store.deleteMissingFiles(
      projectId,
      currentPaths,
      snapshot
    )
    if (!deletedMissing)
    {
      if (state.attempt >= MAX_STALE_SOURCE_RETRIES)
      {
        throw new Error(
          'Project index changed concurrently during cleanup; retry after the active indexers settle'
        )
      }
      return this.refresh(projectId, options, {
        attempt: state.attempt + 1,
        committed: state.committed,
        previousStale: new Set(retryStale),
        skippedStale: state.skippedStale,
      })
    }

    // a file stored by an earlier try may since have gone or changed again
    const stale = new Set([
      ...retryStale,
      ...[...state.skippedStale].filter((path) => currentPaths.has(path)),
    ])
    const counted = [...state.committed].filter(
      ([path]) => currentPaths.has(path) && !stale.has(path)
    )
    return {
      totalFiles:
        changed.length +
        unchangedPaths.length -
        stale.size -
        refusedPaths.length,
      embeddedFiles: counted.length,
      chunks: counted.reduce((sum, [, chunks]) => sum + chunks, 0),
      skippedFiles: [...skippedPaths, ...stale, ...refusedPaths],
      ...(truncated ? { truncated } : {}),
    }
  }

  private async refreshDeduped(
    options: RefreshOptions = {}
  ): Promise<IndexStats>
  {
    const force = options.force ?? false
    const key = this.refreshKey()

    // share an in-flight refresh for the same project and embedding space
    while (true)
    {
      const existing = inFlightRefreshes.get(key)
      if (!existing) break

      const stats = await existing.promise
      if (!force || existing.force) return stats
    }

    const promise = (async () =>
    {
      const projectId = this.store.ensureProject(this.cwd)
      return this.refresh(projectId, options)
    })()

    inFlightRefreshes.set(key, { force, promise })

    try
    {
      return await promise
    }
    finally
    {
      if (inFlightRefreshes.get(key)?.promise === promise)
      {
        inFlightRefreshes.delete(key)
      }
    }
  }

  // build or refresh the index, sharing concurrent work for the same project
  async ensureIndexed(options?: RefreshOptions): Promise<IndexStats>
  {
    return this.refreshDeduped(options)
  }

  async search(query: string, limit?: number): Promise<SearchHit[]>
  {
    return (await this.searchWithStats(query, limit)).hits
  }

  // search & say how much of the project the answer covers
  async searchWithStats(query: string, limit?: number): Promise<SearchResult>
  {
    const trimmed = query.trim()
    if (!trimmed) return { hits: [] }

    const stats = await this.refreshDeduped()

    const [queryVector] = await this.embedder.embed([trimmed])
    if (!queryVector) return { hits: [], stats }

    const projectId = this.store.ensureProject(this.cwd)
    const hits = this.store.search(projectId, queryVector, clampLimit(limit))
    return { hits, stats }
  }
}
