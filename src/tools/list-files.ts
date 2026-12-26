// src/tools/list-files.ts
// list directory contents as an indented tree

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'
import { getCwd } from '../cwd.js'
import { checkWorkspacePath } from '../shared/workspace-path.js'
import { clamp } from '../utils/clamp.js'
import { toErrorMessage } from '../utils/errors.js'
import { createIgnoredEntrySet } from '../shared/ignored-entries.js'
import {
  formatProjectDirectoryPath,
  formatProjectTreeEntryName,
  shouldIncludeProjectTreeEntry,
} from '../shared/project-tree.js'

const MAX_ENTRIES = 200
const DEFAULT_DEPTH = 2
const MAX_DEPTH = 5
const INDENT = '  '

// noise names to always skip
const IGNORED = createIgnoredEntrySet()

// entry collected during traversal
interface Entry
{
  name: string
  depth: number
  isDir: boolean
  isSymlink: boolean
}

// visible entries of one directory in name order, w/ one past the cap so the
// caller can tell a full list from a cut one
async function readEntries(dir: string, depth: number): Promise<Entry[]>
{
  const dirents = (await readdir(dir, { withFileTypes: true }))
    .filter((d) =>
      shouldIncludeProjectTreeEntry(
        { name: d.name, isDir: d.isDirectory(), isSymlink: d.isSymbolicLink() },
        IGNORED
      )
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_ENTRIES + 1)
  const entries: Entry[] = []
  for (const dirent of dirents)
  {
    const isSymlink = dirent.isSymbolicLink()
    // a dangling link still shows, as a link that is no directory
    const isDir = isSymlink
      ? await stat(join(dir, dirent.name)).then(
          (info) => info.isDirectory(),
          () => false
        )
      : dirent.isDirectory()
    entries.push({ name: dirent.name, depth, isDir, isSymlink })
  }
  return entries
}

// the requested directory's own entries come first, so one big child cannot
// hide its siblings; children then share what is left of the cap, depth-first
// so they stay attached to their parent. throws when root cannot be read
async function collectEntries(
  root: string,
  maxDepth: number
): Promise<{ entries: Entry[]; truncated: boolean }>
{
  const top = await readEntries(root, 0)
  if (top.length > MAX_ENTRIES)
  {
    return { entries: top.slice(0, MAX_ENTRIES), truncated: true }
  }

  const entries: Entry[] = []
  let room = MAX_ENTRIES - top.length
  let truncated = false

  async function walkChildren(dir: string, entry: Entry): Promise<void>
  {
    const depth = entry.depth + 1
    if (truncated || !entry.isDir || entry.isSymlink || !(depth < maxDepth))
    {
      return
    }
    const path = join(dir, entry.name)
    for (const child of await readEntries(path, depth).catch(() => []))
    {
      if (room === 0)
      {
        truncated = true
        return
      }
      room--
      entries.push(child)
      await walkChildren(path, child)
      if (truncated) return
    }
  }

  for (const entry of top)
  {
    entries.push(entry)
    await walkChildren(root, entry)
  }
  return { entries, truncated }
}

// format entries into an indented tree string
function formatTree(
  cwd: string,
  root: string,
  entries: Entry[],
  truncated: boolean
): string
{
  const lines: string[] = [formatProjectDirectoryPath(cwd, root)]

  for (const entry of entries)
  {
    const indent = INDENT.repeat(entry.depth + 1)
    lines.push(`${indent}${formatProjectTreeEntryName(entry)}`)
  }

  if (truncated)
  {
    lines.push(
      `(Showing first ${MAX_ENTRIES} entries — use a smaller depth or more specific path)`
    )
  }

  return lines.join('\n')
}

export const listFilesTool: Tool = {
  name: 'list_files',
  description:
    "List directory contents as an indented tree. Directories are marked w/ trailing '/'. Skips .git, node_modules, & other common noise directories.",
  subagentSafe: true,
  parallelSafe: true,
  display: { label: 'List', summarize: (args) => String(args.path ?? '.') },
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory to list (default: working directory)',
      },
      depth: {
        type: 'number',
        description: `Max recursion depth (default: ${DEFAULT_DEPTH}, max: ${MAX_DEPTH})`,
      },
    },
    required: [],
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const cwd = context?.cwd ?? getCwd()
    const allowed = await checkWorkspacePath(
      cwd,
      args.path as string | undefined,
      context?.allowOutsideWorkspace === true
    )
    if (!allowed.ok) return { output: '', error: allowed.error }

    const path = allowed.path
    const rawDepth = (args.depth as number) ?? DEFAULT_DEPTH
    const depth = clamp(Math.floor(rawDepth), 1, MAX_DEPTH)

    // verify the path is a directory
    try
    {
      const stats = await stat(path)
      if (!stats.isDirectory())
      {
        return { output: '', error: `${path} is not a directory` }
      }
    }
    catch
    {
      return { output: '', error: `Cannot access ${path}: no such directory` }
    }

    try
    {
      const { entries, truncated } = await collectEntries(path, depth)
      if (entries.length === 0)
      {
        return { output: `${formatProjectDirectoryPath(cwd, path)} (empty)` }
      }
      return { output: formatTree(cwd, path, entries, truncated) }
    }
    catch (err)
    {
      return {
        output: '',
        error: `Cannot read ${path}: ${toErrorMessage(err)}`,
      }
    }
  },
}
