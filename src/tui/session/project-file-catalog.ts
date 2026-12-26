// src/tui/session/project-file-catalog.ts
// own one interactive session's refreshable project-file snapshots

import {
  collectProjectFileSuggestions,
  type ProjectFileSuggestions,
} from '../prompt/file-suggestions.js'

export type ProjectFileCollector = (
  cwd: string,
  signal: AbortSignal
) => Promise<ProjectFileSuggestions | readonly string[]>

interface CatalogEntry
{
  generation: number
  controller: AbortController
  snapshot?: ProjectFileSuggestions
  pending?: Promise<ProjectFileSuggestions>
  // true once a same-cwd invalidation restarted this in-flight request
  restarted?: boolean
  // true when another same-cwd invalidation arrived during the restart
  dirty?: boolean
  restart?: () => void
  rejectStale?: () => void
}

function freezeSuggestions(
  result: ProjectFileSuggestions | readonly string[]
): ProjectFileSuggestions
{
  const files = 'files' in result ? result.files : result
  const truncated = 'files' in result ? result.truncated : false
  return Object.freeze({
    files: Object.freeze([...files]),
    truncated,
  })
}

export class StaleProjectFileCatalogRequestError extends Error
{
  constructor(cwd: string)
  {
    super(`Project file request for ${cwd} is stale`)
    this.name = 'StaleProjectFileCatalogRequestError'
  }
}

export class ProjectFileCatalog
{
  private readonly entries = new Map<string, CatalogEntry>()
  private readonly outstandingCollections = new Set<Promise<void>>()
  private nextGeneration = 1
  private disposed = false
  private disposePromise: Promise<void> | null = null

  constructor(
    private readonly collect: ProjectFileCollector = collectProjectFileSuggestions
  )
  {}

  listSuggestions(cwd: string): Promise<ProjectFileSuggestions>
  {
    if (this.disposed) return Promise.reject(this.staleError(cwd))
    const entry = this.entries.get(cwd)
    if (entry?.pending) return entry.pending
    if (entry?.snapshot) return Promise.resolve(entry.snapshot)
    return this.startCollection(cwd)
  }

  refreshSuggestions(cwd: string): Promise<ProjectFileSuggestions>
  {
    if (this.disposed) return Promise.reject(this.staleError(cwd))
    const current = this.entries.get(cwd)
    if (current) this.retireEntry(cwd, current)
    return this.startCollection(cwd, current?.snapshot)
  }

  list(cwd: string): Promise<string[]>
  {
    return this.listSuggestions(cwd).then(
      (snapshot) => snapshot.files as string[]
    )
  }

  refresh(cwd: string): Promise<string[]>
  {
    return this.refreshSuggestions(cwd).then(
      (snapshot) => snapshot.files as string[]
    )
  }

  invalidate(cwd?: string): void
  {
    if (cwd !== undefined)
    {
      const entry = this.entries.get(cwd)
      if (!entry) return
      if (entry.pending)
      {
        // watcher invalidation on the active cwd refreshes in place once
        // instead of dropping the live caller; further bursts mark it dirty
        entry.snapshot = undefined
        if (!entry.restarted)
        {
          entry.restarted = true
          entry.restart?.()
        }
        else
        {
          entry.dirty = true
        }
        return
      }
      this.entries.delete(cwd)
      return
    }

    for (const [entryCwd, entry] of this.entries)
    {
      this.retireEntry(entryCwd, entry)
    }
    this.entries.clear()
  }

  dispose(): Promise<void>
  {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.invalidate()
    const outstanding = [...this.outstandingCollections]
    this.disposePromise = Promise.all(outstanding).then(() => undefined)
    return this.disposePromise
  }

  private invokeCollector(
    cwd: string,
    signal: AbortSignal
  ): Promise<ProjectFileSuggestions | readonly string[]>
  {
    let collected: Promise<ProjectFileSuggestions | readonly string[]>
    try
    {
      collected = this.collect(cwd, signal)
    }
    catch (error)
    {
      collected = Promise.reject(error)
    }
    this.trackCollection(collected)
    return collected
  }

  private startCollection(
    cwd: string,
    previousSnapshot?: ProjectFileSuggestions
  ): Promise<ProjectFileSuggestions>
  {
    const entry: CatalogEntry = {
      generation: this.nextGeneration++,
      controller: new AbortController(),
      snapshot: previousSnapshot,
    }
    this.entries.set(cwd, entry)

    let settled = false
    let attempt = 0
    const pending = new Promise<ProjectFileSuggestions>((resolve, reject) =>
    {
      const clearPending = () =>
      {
        entry.pending = undefined
        entry.restart = undefined
        entry.rejectStale = undefined
      }
      entry.rejectStale = () =>
      {
        if (settled) return
        settled = true
        reject(this.staleError(cwd))
      }

      const run = (): void =>
      {
        const runAttempt = ++attempt
        const controller = new AbortController()
        entry.controller = controller
        const isCurrent = () =>
          !settled &&
          attempt === runAttempt &&
          this.entries.get(cwd)?.generation === entry.generation
        const checkReplaced = () =>
        {
          if (
            !settled &&
            this.entries.get(cwd)?.generation !== entry.generation
          )
          {
            entry.rejectStale?.()
          }
        }

        void this.invokeCollector(cwd, controller.signal).then(
          (result) =>
          {
            if (!isCurrent()) return checkReplaced()
            settled = true
            const snapshot = freezeSuggestions(result)
            clearPending()
            if (entry.dirty) this.entries.delete(cwd)
            else entry.snapshot = snapshot
            resolve(snapshot)
          },
          (error: unknown) =>
          {
            if (!isCurrent()) return checkReplaced()
            settled = true
            clearPending()
            if (entry.dirty) this.entries.delete(cwd)
            reject(error)
          }
        )
      }

      entry.restart = () =>
      {
        if (settled || this.entries.get(cwd)?.generation !== entry.generation)
          return
        entry.controller.abort(this.staleError(cwd))
        run()
      }

      run()
    })
    entry.pending = pending
    return pending
  }

  private retireEntry(cwd: string, entry: CatalogEntry): void
  {
    const error = this.staleError(cwd)
    if (entry.pending) entry.controller.abort(error)
    entry.rejectStale?.()
  }

  private trackCollection(collection: Promise<unknown>): void
  {
    const joined = collection.then(
      () => undefined,
      () => undefined
    )
    this.outstandingCollections.add(joined)
    void joined.then(() => this.outstandingCollections.delete(joined))
  }

  private staleError(cwd: string): StaleProjectFileCatalogRequestError
  {
    return new StaleProjectFileCatalogRequestError(cwd)
  }
}
