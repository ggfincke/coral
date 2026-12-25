// src/agent/watcher.ts
// session-owned native file events with bounded hints and joined retirement

import { watch, type FSWatcher } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { createIgnoredEntrySet } from '../shared/ignored-entries.js'
import { isPathInsideProject } from '../utils/path-containment.js'

const DEBOUNCE_MS = 75
const FALLBACK_INTERVAL_MS = 30_000
// the kernel's watch limit is shared w/ every other program of this user
const MAX_WATCHED_FOLDERS = 20_000
const MAX_CHANGED_PATHS = 256
const MAX_CHANGED_PATH_CHARS = 4_096

interface ProjectWatcherCallbacks
{
  onFilesChanged: (paths: readonly string[] | null) => void
  onProjectFilesChanged: () => void
}

// native events are hints only; periodic invalidation refreshes catalog
// snapshots after missed events without reading any project file here
export class ProjectWatcher
{
  private watcher?: FSWatcher
  // one watch per folder where the system has no recursive watch
  private readonly folders = new Map<string, FSWatcher>()
  private readonly unvisited = new Set<string>()
  private walking = false
  private readonly ignored = createIgnoredEntrySet()
  private readonly changed = new Set<string>()
  private allChanged = false
  private catalogChanged = false
  private retired = false
  private flushTimer?: ReturnType<typeof setTimeout>
  private readonly fallbackTimer: ReturnType<typeof setInterval>
  private closePromise: Promise<void> = Promise.resolve()

  constructor(
    private readonly cwd: string,
    private readonly callbacks: ProjectWatcherCallbacks
  )
  {
    if (process.platform === 'darwin' || process.platform === 'win32')
    {
      this.watchRecursively()
    }
    else
    {
      // ignored folders are never walked, so git's own ignore file is named here
      this.visit(cwd, join(cwd, '.git', 'info'))
    }
    this.fallbackTimer = setInterval(
      () => this.enqueue(null, true),
      FALLBACK_INTERVAL_MS
    )
    this.fallbackTimer.unref()
  }

  private watchRecursively(): void
  {
    try
    {
      const watcher = watch(
        this.cwd,
        { recursive: true, persistent: false },
        (event, filename) =>
        {
          this.enqueue(filename, event === 'rename')
        }
      )
      this.watcher = watcher
      this.closePromise = new Promise((resolveClosed) =>
        watcher.once('close', resolveClosed)
      )
      watcher.on('error', () =>
      {
        this.enqueue(null, true)
        watcher.close()
      })
    }
    catch
    {
      // request-time metadata checks and periodic catalog invalidation remain
      this.enqueue(null, true)
    }
  }

  // on Linux a recursive watch visits every folder in one go, ignored ones too,
  // & gives up on the first it cannot read; walk only what is wanted instead
  private visit(...folders: string[]): void
  {
    for (const folder of folders) this.unvisited.add(folder)
    if (this.walking) return
    this.walking = true
    this.closePromise = this.walk()
  }

  private async walk(): Promise<void>
  {
    let attached = 0
    // folders found on the way join the same set, nearest to the root first
    for (const folder of this.unvisited)
    {
      this.unvisited.delete(folder)
      try
      {
        // the project folder may be a link; links below it are not followed
        const info = await (folder === this.cwd ? stat(folder) : lstat(folder))
        if (!info.isDirectory() || this.folders.has(folder)) continue
        if (this.retired || this.folders.size >= MAX_WATCHED_FOLDERS) break
        // watch before listing, so a folder made in between is not missed
        this.watchFolder(folder)
        attached++
        for (const entry of await readdir(folder, { withFileTypes: true }))
        {
          if (!entry.isDirectory() || this.ignored.has(entry.name)) continue
          this.unvisited.add(join(folder, entry.name))
        }
      }
      catch (err)
      {
        // out of watches: the timer covers the rest. any other folder that
        // vanished or cannot be read is left out on its own
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOSPC' || code === 'EMFILE') break
      }
    }
    this.unvisited.clear()
    this.walking = false
    // files may have changed before their folder was watched
    if (attached > 0) this.enqueue(null, true)
  }

  private watchFolder(folder: string): void
  {
    const watcher = watch(folder, { persistent: false }, (event, filename) =>
    {
      if (filename === null) return this.enqueue(null, true)
      const path = join(folder, filename)
      const renamed = event === 'rename'
      this.enqueue(relative(this.cwd, path), renamed)
      if (!renamed || this.retired || this.ignored.has(filename)) return
      // the name was added, removed or replaced; its old watches are stale
      this.dropFolder(path)
      this.visit(path)
    })
    watcher.on('error', () =>
    {
      this.dropFolder(folder)
      this.enqueue(null, true)
    })
    this.folders.set(folder, watcher)
  }

  private dropFolder(path: string): void
  {
    // folders are watched from the top down, so an unknown one has none below
    if (!this.folders.has(path)) return
    for (const [folder, watcher] of this.folders)
    {
      if (folder !== path && !folder.startsWith(path + sep)) continue
      this.folders.delete(folder)
      watcher.close()
    }
  }

  // retirement closes event admission synchronously before joining native close
  dispose(): Promise<void>
  {
    if (!this.retired)
    {
      this.retired = true
      clearTimeout(this.flushTimer)
      clearInterval(this.fallbackTimer)
      this.changed.clear()
      this.watcher?.close()
      this.unvisited.clear()
      const closed = [...this.folders.values()].map(
        (watcher) =>
          new Promise((resolveClosed) =>
          {
            watcher.once('close', resolveClosed)
            watcher.close()
          })
      )
      this.folders.clear()
      this.closePromise = Promise.all([this.closePromise, ...closed]).then(
        () => undefined
      )
    }
    return this.closePromise
  }

  private enqueue(filename: string | null, rename: boolean): void
  {
    if (this.retired) return
    if (filename === null)
    {
      this.allChanged = true
    }
    else
    {
      const absolute = resolve(this.cwd, filename)
      if (!isPathInsideProject(this.cwd, absolute)) return
      const path = relative(this.cwd, absolute).split(sep).join('/')
      const ignoreRule =
        path === '.gitignore' ||
        path.endsWith('/.gitignore') ||
        path === '.git/info/exclude'
      if (!ignoreRule && path.split('/').some((part) => this.ignored.has(part)))
        return
      this.catalogChanged ||= ignoreRule
      if (
        path.length > MAX_CHANGED_PATH_CHARS ||
        this.changed.size >= MAX_CHANGED_PATHS
      )
      {
        this.allChanged = true
        this.changed.clear()
      }
      else if (!this.allChanged)
      {
        this.changed.add(absolute)
      }
    }
    this.catalogChanged ||= rename
    this.flushTimer ??= setTimeout(() => this.flush(), DEBOUNCE_MS)
    this.flushTimer.unref()
  }

  private flush(): void
  {
    this.flushTimer = undefined
    if (this.retired) return
    const paths = this.allChanged ? null : [...this.changed]
    const catalogChanged = this.catalogChanged
    this.changed.clear()
    this.allChanged = false
    this.catalogChanged = false
    try
    {
      this.callbacks.onFilesChanged(paths)
    }
    catch
    {
      // watcher notifications must not interrupt an interactive turn
    }
    if (catalogChanged)
    {
      try
      {
        this.callbacks.onProjectFilesChanged()
      }
      catch
      {
        // catalog refresh remains available explicitly after a callback failure
      }
    }
  }
}
