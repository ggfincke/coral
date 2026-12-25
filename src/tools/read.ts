// src/tools/read.ts
// read file contents from disk

import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'
import { readFileGuarded } from './file-utils.js'
import { getCwd } from '../cwd.js'
import { checkWorkspacePath } from '../shared/workspace-path.js'
import { trimTrailingHighSurrogate } from '../utils/ellipsize.js'
import { formatNotUtf8Notice } from '../utils/file-read.js'
import { MAX_LOCAL_TOOL_OUTPUT_CHARS } from '../utils/limits.js'

function pageHeader(
  notice: string,
  offset: number,
  end: number,
  total: number
): string
{
  const next = end < total ? ` Next offset: ${end + 1}.` : ''
  return `${notice}Lines ${offset}-${end} of ${total}.${next}\n`
}

// fit whole contiguous lines under maxChars so the loop does not slice the middle
function formatBoundedPage(
  lines: readonly string[],
  offset: number,
  limit: number | undefined,
  notice: string,
  maxChars: number
): { output: string; to: number; cutLine?: true }
{
  const requested = Math.min(limit ?? lines.length, lines.length - offset + 1)
  if (requested <= 0)
  {
    return {
      output: `${notice}Empty page at line ${offset}; total lines: ${lines.length}.`,
      to: offset - 1,
    }
  }

  const maxEnd = offset + requested - 1
  let end = offset - 1
  let bodyChars = 0
  for (let i = offset - 1; i < maxEnd; i++)
  {
    const nextChars = bodyChars + lines[i]!.length
    if (
      pageHeader(notice, offset, i + 1, lines.length).length + nextChars >
      maxChars
    )
    {
      break
    }
    bodyChars = nextChars
    end = i + 1
  }

  // a single line longer than the budget still returns its prefix & advances
  if (end < offset)
  {
    const line = lines[offset - 1]!
    const next = offset < lines.length ? ` Next offset: ${offset + 1}.` : ''
    const lead = `${notice}Line ${offset} of ${lines.length} (truncated to fit output limit; ${line.length} chars).${next}\n`
    const room = Math.max(maxChars - lead.length, 0)
    return {
      output: lead + trimTrailingHighSurrogate(line.slice(0, room)),
      to: offset,
      cutLine: true,
    }
  }

  return {
    output:
      pageHeader(notice, offset, end, lines.length) +
      lines.slice(offset - 1, end).join(''),
    to: end,
  }
}

export const readTool: Tool = {
  name: 'read_file',
  description:
    'Read a file, optionally paging by 1-based line offset and line limit.',
  subagentSafe: true,
  parallelSafe: true,
  display: {
    label: 'Read',
    summarize: (args) =>
    {
      const path = String(args.path ?? '')
      const offset =
        typeof args.offset === 'number' &&
        Number.isSafeInteger(args.offset) &&
        args.offset >= 1
          ? args.offset
          : undefined
      const limit =
        typeof args.limit === 'number' &&
        Number.isSafeInteger(args.limit) &&
        args.limit >= 1
          ? args.limit
          : undefined
      if (offset === undefined && limit === undefined) return path
      const start = offset ?? 1
      const range =
        limit !== undefined ? `${start}-${start + limit - 1}` : `${start}+`
      return path ? `${path}:${range}` : `lines ${range}`
    },
  },
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute or relative file path' },
      offset: {
        type: 'integer',
        minimum: 1,
        description: 'First line to read (1-based)',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        description: 'Maximum lines to return',
      },
    },
    required: ['path'],
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    for (const key of ['offset', 'limit'] as const)
    {
      const value = args[key]
      if (
        value !== undefined &&
        (!Number.isSafeInteger(value) || (value as number) < 1)
      )
      {
        return { output: '', error: `${key} must be a positive integer` }
      }
    }
    const cwd = context?.cwd ?? getCwd()
    const allowed = await checkWorkspacePath(
      cwd,
      args.path as string | undefined,
      context?.allowOutsideWorkspace === true
    )
    if (!allowed.ok) return { output: '', error: allowed.error }

    const result = await readFileGuarded(allowed.path, {
      root: allowed.root,
      action: 'read',
      bashAvailable: context?.bashAvailable,
    })
    if (!result.ok)
    {
      if (result.reason === 'missing') context?.forgetFile?.(allowed.path)
      return result.result
    }

    const notice = result.lossy ? formatNotUtf8Notice(allowed.path) : ''
    const cap = context?.maxOutputChars ?? MAX_LOCAL_TOOL_OUTPUT_CHARS
    const paged = args.offset !== undefined || args.limit !== undefined
    const { path } = allowed
    const { content } = result
    // preserve line endings without counting a trailing newline as an extra line
    const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? []
    const total = lines.length
    const from = (args.offset as number | undefined) ?? 1
    const pageWithin = (maxChars: number): ToolResult =>
    {
      const page = formatBoundedPage(
        lines,
        from,
        args.limit as number | undefined,
        notice,
        maxChars
      )
      // a line over the cap is as seen as it can get; one cut for a tighter
      // budget can still be read in full later
      const to = page.cutLine && maxChars < cap ? page.to - 1 : page.to
      return {
        output: page.output,
        shown: { path, content, from, to, total },
        shorten: pageWithin,
      }
    }
    if (paged || notice.length + content.length > cap) return pageWithin(cap)
    return {
      output: notice + content,
      shown: { path, content, from, to: total, total },
      shorten: pageWithin,
    }
  },
}
