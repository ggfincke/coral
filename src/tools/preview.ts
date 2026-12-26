// src/tools/preview.ts
// approval previews: file diffs, commit & push targets, and calls that will be refused

import { getCwd } from '../cwd.js'
import { computeDiff } from '../utils/diff.js'
import {
  formatPreviewSkipMessage,
  readRequiredTextFile,
  readOptionalPreviousTextFile,
} from '../utils/file-read.js'
import { pluralize } from '../utils/pluralize.js'
import { BASH_DEFAULT_TIMEOUT_MS } from './bash.js'
import { applyEdit, type ApplyEditResult } from './edit-operation.js'
import { fileContentHash } from './file-utils.js'
import { describeCommit, describePush } from './git.js'
import { builtInCatalog } from './registry.js'
import { validateToolArgs } from './validation.js'
import { checkWritePath } from '../shared/workspace-path.js'

export type ToolDiffPreview =
  | {
      kind: 'diff'
      diff: string
      beforeHash?: string | null
      resolvedPath?: string
    }
  // omitted: the call can go through although the user cannot read its content
  | {
      kind: 'message'
      message: string
      omitted?: boolean
      beforeHash?: string | null
      resolvedPath?: string
    }

export interface ToolDiffPreviewOptions
{
  cwd?: string
  allowOutsideWorkspace?: boolean
}

// a changed file without a displayable diff still explains the missing preview
function diffPreview(
  before: string,
  after: string,
  beforeHash: string | null
): ToolDiffPreview | null
{
  if (before === after) return null
  const diff = computeDiff(before, after, { full: true })
  if (diff) return { kind: 'diff', diff, beforeHash }
  const lines = pluralize(after.split('\n').length, 'line')
  return {
    kind: 'message',
    message: `Change not shown, it is too large to diff: the new file has ${lines}, ${pluralize(after.length, 'character')}.`,
    omitted: true,
    beforeHash,
  }
}

// the tool will refuse this file, so say that instead of showing a lossy diff
function notUtf8Preview(path: string, beforeHash: string): ToolDiffPreview
{
  return {
    kind: 'message',
    message: `Preview skipped: ${path} is not valid UTF-8; the tool will refuse to change it.`,
    beforeHash,
  }
}

// why edit_file will refuse, since there is no diff to judge the call by; the
// hash keeps that true if the file changes before the user answers
function editRefusalPreview(
  path: string,
  { reason, count }: Extract<ApplyEditResult, { ok: false }>,
  beforeHash: string
): ToolDiffPreview
{
  const cause =
    reason === 'not_found'
      ? 'old_string is not in the file'
      : reason === 'multiple' || reason === 'ambiguous'
        ? `old_string matches ${count} places in the file`
        : 'old_string and new_string do not name a clear change'
  return {
    kind: 'message',
    message: `Preview skipped: ${cause}; the tool will refuse to change ${path}.`,
    beforeHash,
  }
}

// a longer or shorter limit than usual is part of what gets approved
function timeoutPreview(timeout: unknown): ToolDiffPreview | null
{
  if (timeout === undefined || timeout === BASH_DEFAULT_TIMEOUT_MS) return null
  return {
    kind: 'message',
    message: `Timeout: ${String(timeout)} ms (default ${BASH_DEFAULT_TIMEOUT_MS} ms)`,
  }
}

// args are already checked & converted the way the tool will get them
async function previewCall(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  allowOutsideWorkspace: boolean
): Promise<ToolDiffPreview | null>
{
  if (toolName === 'bash') return timeoutPreview(args.timeout)
  if (toolName === 'git_push')
  {
    const message = await describePush(args, cwd)
    return message ? { kind: 'message', message } : null
  }
  if (toolName === 'git_commit')
  {
    return { kind: 'message', message: await describeCommit(cwd) }
  }
  if (toolName !== 'write_file' && toolName !== 'edit_file') return null

  const allowed = await checkWritePath(
    cwd,
    args.path as string,
    allowOutsideWorkspace
  )
  if (!allowed.ok)
  {
    return { kind: 'message', message: `Preview skipped: ${allowed.error}` }
  }
  const { path, root, target, link } = allowed
  const read =
    toolName === 'write_file'
      ? readOptionalPreviousTextFile
      : readRequiredTextFile
  const before = await read(path, { root, expectedTarget: target })
  if (!before.ok)
  {
    return {
      kind: 'message',
      message: formatPreviewSkipMessage(before),
      ...link,
    }
  }
  const beforeHash = before.existed ? fileContentHash(before.content) : null
  if (before.lossy && beforeHash)
  {
    return { ...notUtf8Preview(path, beforeHash), ...link }
  }
  let after = String(args.content ?? '')
  if (toolName === 'edit_file' && beforeHash)
  {
    const result = applyEdit(
      before.content,
      String(args.old_string ?? ''),
      String(args.new_string ?? ''),
      Boolean(args.replace_all)
    )
    if (!result.ok)
      return { ...editRefusalPreview(path, result, beforeHash), ...link }
    after = result.after
  }
  const preview = diffPreview(before.content, after, beforeHash)
  if (preview) return { ...preview, ...link }
  // even an empty create through a linked folder needs a target to approve
  if (!link.resolvedPath) return null
  return {
    kind: 'message',
    message: before.existed
      ? 'File contents unchanged.'
      : 'Creates an empty file.',
    beforeHash,
    ...link,
  }
}

// compute an approval diff without touching disk; null means no preview
export async function previewToolDiff(
  toolName: string,
  rawArgs: Record<string, unknown>,
  options: ToolDiffPreviewOptions = {}
): Promise<ToolDiffPreview | null>
{
  try
  {
    const tool = builtInCatalog.get(toolName)
    if (!tool) return null
    const checked = validateToolArgs(tool, rawArgs)
    if (!checked.ok)
    {
      return {
        kind: 'message',
        message: `This call will be refused. ${checked.error}`,
      }
    }
    return await previewCall(
      toolName,
      checked.args,
      options.cwd ?? getCwd(),
      options.allowOutsideWorkspace === true
    )
  }
  catch
  {
    // preview failures must never block the approval prompt
  }

  return null
}
