// src/tools/preview.ts
// workspace-aware write_file and edit_file approval previews, plus push targets

import { getCwd } from '../cwd.js'
import { computeDiff } from '../utils/diff.js'
import {
  formatPreviewSkipMessage,
  readRequiredTextFile,
  readOptionalPreviousTextFile,
} from '../utils/file-read.js'
import { pluralize } from '../utils/pluralize.js'
import { applyEdit } from './edit-operation.js'
import { describeCommit, describePush } from './git.js'
import { checkWorkspacePath } from '../shared/workspace-path.js'

export type ToolDiffPreview =
  | { kind: 'diff'; diff: string }
  // omitted: the call can go through although the user cannot read its content
  | { kind: 'message'; message: string; omitted?: boolean }

export interface ToolDiffPreviewOptions
{
  cwd?: string
  allowOutsideWorkspace?: boolean
}

// a changed file without a displayable diff still explains the missing preview
function diffPreview(before: string, after: string): ToolDiffPreview | null
{
  if (before === after) return null
  const diff = computeDiff(before, after, { full: true })
  if (diff) return { kind: 'diff', diff }
  const lines = pluralize(after.split('\n').length, 'line')
  return {
    kind: 'message',
    message: `Change not shown, it is too large to diff: the new file has ${lines}, ${pluralize(after.length, 'character')}.`,
    omitted: true,
  }
}

// the tool will refuse this file, so say that instead of showing a lossy diff
function notUtf8Preview(path: string): ToolDiffPreview
{
  return {
    kind: 'message',
    message: `Preview skipped: ${path} is not valid UTF-8; the tool will refuse to change it.`,
  }
}

// compute an approval diff without touching disk; null means no preview
export async function previewToolDiff(
  toolName: string,
  args: Record<string, unknown>,
  options: ToolDiffPreviewOptions = {}
): Promise<ToolDiffPreview | null>
{
  try
  {
    const cwd = options.cwd ?? getCwd()
    if (toolName === 'git_push')
    {
      const message = await describePush(args, cwd)
      return message ? { kind: 'message', message } : null
    }
    if (toolName === 'git_commit')
    {
      return { kind: 'message', message: await describeCommit(cwd) }
    }
    if (toolName === 'write_file')
    {
      const allowed = await checkWorkspacePath(
        cwd,
        args.path as string | undefined,
        options.allowOutsideWorkspace === true
      )
      if (!allowed.ok)
      {
        return { kind: 'message', message: `Preview skipped: ${allowed.error}` }
      }

      const before = await readOptionalPreviousTextFile(allowed.path, {
        root: allowed.root,
      })
      if (!before.ok)
      {
        return { kind: 'message', message: formatPreviewSkipMessage(before) }
      }
      if (before.lossy) return notUtf8Preview(allowed.path)
      return diffPreview(before.content, String(args.content ?? ''))
    }

    if (toolName === 'edit_file')
    {
      const allowed = await checkWorkspacePath(
        cwd,
        args.path as string | undefined,
        options.allowOutsideWorkspace === true
      )
      if (!allowed.ok)
      {
        return { kind: 'message', message: `Preview skipped: ${allowed.error}` }
      }

      const before = await readRequiredTextFile(allowed.path, {
        root: allowed.root,
      })
      if (!before.ok)
      {
        return { kind: 'message', message: formatPreviewSkipMessage(before) }
      }
      if (before.lossy) return notUtf8Preview(allowed.path)
      const result = applyEdit(
        before.content,
        String(args.old_string ?? ''),
        String(args.new_string ?? ''),
        Boolean(args.replace_all)
      )
      return result.ok ? diffPreview(before.content, result.after) : null
    }
  }
  catch
  {
    // preview failures must never block the approval prompt
  }

  return null
}
