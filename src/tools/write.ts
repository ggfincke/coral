// src/tools/write.ts
// write content to a file, creating directories as needed

import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'
import { checkWritePath, formatWritePath } from '../shared/workspace-path.js'
import { getCwd } from '../cwd.js'
import { formatBytes } from '../utils/bytes.js'
import { computeDiff } from '../utils/diff.js'
import { toErrorMessage } from '../utils/errors.js'
import { formatNotUtf8Refusal, previewMismatchError } from './file-utils.js'
import {
  createRegularFile,
  overwriteRegularFile,
  readOptionalPreviousTextFile,
  TEXT_FILE_READ_LIMIT_BYTES,
} from '../utils/file-read.js'

// a new path that starts or ends in whitespace is a slip: it looks like the
// plain one everywhere & leaves the intended file alone
function outerWhitespaceError(rawPath: string): string | null
{
  return rawPath.trim() === rawPath
    ? null
    : `Refusing to create ${JSON.stringify(rawPath)}: the path starts or ends with whitespace. Remove it & call the tool again.`
}

export const writeTool: Tool = {
  name: 'write_file',
  description: 'Write content to a file, creating directories as needed.',
  display: { label: 'Write', summarize: (args) => String(args.path ?? '') },
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path to write to' },
      content: { type: 'string', description: 'Content to write' },
    },
    required: ['path', 'content'],
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const cwd = context?.cwd ?? getCwd()
    const rawPath = args.path as string
    // half a surrogate pair is written as U+FFFD; keep the text undo will find
    const content = (args.content as string).toWellFormed()
    const contentBytes = Buffer.byteLength(content, 'utf-8')
    const allowOutside = context?.allowOutsideWorkspace === true
    let path = rawPath
    try
    {
      const allowed = await checkWritePath(
        cwd,
        rawPath,
        allowOutside,
        context?.previewResolvedPath
      )
      if (!allowed.ok) return { output: '', error: allowed.error }

      path = allowed.path

      // refuse writes that cannot capture before and after snapshots for undo
      if (!allowOutside && contentBytes > TEXT_FILE_READ_LIMIT_BYTES)
      {
        return {
          output: '',
          error:
            `Refusing to write ${path}: content is ` +
            `${formatBytes(contentBytes)}, exceeds ` +
            `${formatBytes(TEXT_FILE_READ_LIMIT_BYTES)} undo capture limit`,
        }
      }

      const before = await readOptionalPreviousTextFile(path, {
        root: allowed.root,
        expectedTarget: allowed.target,
      })
      if (!before.ok)
      {
        return {
          output: '',
          error: allowOutside
            ? `Refusing to write ${path}: ${before.message}`
            : `Refusing to write ${path}: cannot capture undo snapshot (${before.message})`,
        }
      }
      // undo would restore lossy text, not the original bytes
      if (before.lossy)
      {
        return {
          output: '',
          error: formatNotUtf8Refusal('write', path, context?.bashAvailable),
        }
      }
      const stalePreview = previewMismatchError(
        'write',
        path,
        before.existed,
        before.content,
        context?.previewHash
      )
      if (stalePreview) return { output: '', error: stalePreview }
      // the user or a command changed it after the model last saw it
      if (
        before.existed &&
        context?.matchesSeen?.(path, before.content) === false
      )
      {
        return {
          output: '',
          error: `Refusing to write ${path}: it changed since you last read it. Read all of it again, then write.`,
        }
      }

      if (before.existed)
      {
        await overwriteRegularFile(path, content, {
          root: allowed.root,
          expectedTarget: allowed.target,
          original: before.content,
        })
      }
      else
      {
        const error = outerWhitespaceError(rawPath)
        if (error) return { output: '', error }
        await mkdir(dirname(allowed.target), { recursive: true })
        // a folder on the way may have become a link since the first check
        const created = await checkWritePath(
          cwd,
          rawPath,
          allowOutside,
          allowed.link.resolvedPath ?? null
        )
        if (!created.ok) return { output: '', error: created.error }
        await createRegularFile(created.target, content)
      }
      context?.observeFile?.(path, content)
      const display = formatWritePath(
        allowed.requested,
        allowed.link.resolvedPath
      )
      const output = `Wrote ${formatBytes(contentBytes)} to ${display}`
      if (allowOutside)
      {
        return {
          ...allowed.link,
          output: `${output} (not undoable (outside workspace))`,
        }
      }
      return {
        ...allowed.link,
        output,
        diff: computeDiff(before.content, content) ?? undefined,
        change: {
          path,
          before: before.existed ? before.content : null,
          after: content,
        },
      }
    }
    catch (err)
    {
      return {
        output: '',
        error: `Failed to write ${path}: ${toErrorMessage(err)}`,
      }
    }
  },
}
