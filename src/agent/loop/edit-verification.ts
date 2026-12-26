// src/agent/loop/edit-verification.ts
// build the post-edit verification prompt and parse its verdict

import type { UndoFileChange } from '../../types/undo.js'
import { computeDiff } from '../../utils/diff.js'
import { truncateUtf8 } from '../../utils/ellipsize.js'
import { readOptionalPreviousTextFile } from '../../utils/file-read.js'
import { CHARS_PER_TOKEN } from '../../utils/limits.js'

export interface VerificationResult
{
  status: 'pass' | 'fail' | 'unknown'
  // one-line explanation when the check fails
  reason?: string
  editCount: number
  // set when a failed check is feeding back into the model for a fix attempt
  retrying?: boolean
  // the check itself could not run (status stays unknown); reason holds why
  errored?: boolean
}

// cap failed-verification fix attempts before a warn-only finish
export const MAX_VERIFY_REPROMPTS = 1

// the verdict line the self-check subagent must end with; local models often
// bold it or inflect the keyword, so emphasis and a trailing ED are tolerated
const VERDICT_PATTERN = /VERDICT[*_]*[ \t]*:[*_ \t]*(PASS|FAIL)(?:ED)?\b(.*)/i

// emphasis and separators around the reason, never part of it
const REASON_LEAD_PATTERN = /^[\s*_]*[-:\u2014]?[\s*]*/
const REASON_TAIL_PATTERN = /[\s*]+$/

// share of the subagent's prompt limit the joined diffs may fill, leaving the
// rest for its system prompt, tool schemas, and file re-reads
const VERIFY_DIFF_PROMPT_SHARE = 0.5

// share of the same limit the user's own words may fill
const VERIFY_REQUEST_PROMPT_SHARE = 0.2

/** One edit of the turn, as its tool reported it. */
export interface EditDiff
{
  path: string
  diff: string
  // missing for a file outside the workspace, which has no snapshots
  change?: UndoFileChange
}

function fileDiff(
  path: string,
  before: string | null,
  after: string | null,
  body: string
): string
{
  const from = before === null ? '/dev/null' : path
  const to = after === null ? '/dev/null' : path
  return `--- ${from}\n+++ ${to}\n${body}`
}

// one file's change from its state before the turn to the one on disk, since a
// command can change it after the last edit; null when nothing is left of it
async function netFileDiff(
  path: string,
  edits: readonly EditDiff[],
  cwd: string
): Promise<string | null>
{
  const everyDiff = edits.map((edit) => edit.diff).join('\n')
  const first = edits[0]!.change
  const last = edits.at(-1)!.change
  if (!first || !last) return fileDiff(path, '', '', everyDiff)

  const file = await readOptionalPreviousTextFile(path, { root: cwd })
  const before = first.before
  const after = !file.ok ? last.after : file.existed ? file.content : null
  if (before === after) return null
  const body =
    (before ?? '') === (after ?? '')
      ? ''
      : (computeDiff(before ?? '', after ?? '') ?? everyDiff)
  return fileDiff(path, before, after, body)
}

// one diff per file, so replaced & reverted edits are not reviewed
export async function netFileDiffs(
  edits: readonly EditDiff[],
  cwd: string
): Promise<string[]>
{
  const byPath = new Map<string, EditDiff[]>()
  for (const edit of edits)
  {
    const sameFile = byPath.get(edit.path)
    if (sameFile) sameFile.push(edit)
    else byPath.set(edit.path, [edit])
  }

  const diffs: string[] = []
  for (const [path, sameFile] of byPath)
  {
    const diff = await netFileDiff(path, sameFile, cwd)
    if (diff !== null) diffs.push(diff)
  }
  return diffs
}

// cut the joined diffs at a line boundary once they pass the review budget
function boundDiffs(diffs: string[], maxBytes: number): string
{
  const joined = diffs.join('\n\n')
  const kept = truncateUtf8(joined, maxBytes)
  if (kept === joined) return joined

  const lineEnd = kept.lastIndexOf('\n')
  return `${lineEnd > 0 ? kept.slice(0, lineEnd) : kept}\n[diffs truncated to fit the review; re-read the changed files for the rest]`
}

// keep both ends of a long request, since the task can be stated at either
function boundRequest(request: string, maxBytes: number): string
{
  const bytes = Buffer.from(request, 'utf-8')
  if (bytes.length <= maxBytes) return request

  const half = Math.max(Math.floor(maxBytes / 2), 0)
  let tail = bytes.length - half
  // step over the rest of a split character
  while (tail < bytes.length && (bytes[tail]! & 0xc0) === 0x80) tail++
  return `${truncateUtf8(request, half)}\n[request shortened to fit the review]\n${bytes.toString('utf-8', tail)}`
}

// prompt a read-only subagent to review edits against the original request,
// keeping both within a share of the subagent's prompt token limit
export function buildVerifyPrompt(
  request: string,
  diffs: string[],
  promptLimit: number
): string
{
  // the prompt limit counts encoded bytes, so characters would undercount
  const maxBytes = (share: number) =>
    Math.floor(promptLimit * share * CHARS_PER_TOKEN)
  return [
    'You are reviewing code changes another agent just made, checking whether',
    'they correctly & completely satisfy the original request.',
    '',
    'ORIGINAL REQUEST:',
    boundRequest(request, maxBytes(VERIFY_REQUEST_PROMPT_SHARE)),
    '',
    'CHANGES MADE (unified diffs):',
    boundDiffs(diffs, maxBytes(VERIFY_DIFF_PROMPT_SHARE)),
    '',
    'Re-read the changed files if you need surrounding context. Look for logic',
    'errors, missed requirements, broken syntax, & edits that contradict the',
    'request. Do not nitpick style or suggest unrelated improvements.',
    '',
    'End your reply with a single line, exactly one of:',
    'VERDICT: PASS',
    'VERDICT: FAIL - <one-line reason>',
  ].join('\n')
}

// return a corrective message after a failed self-check
export function buildVerifyReprompt(reason?: string): string
{
  const problem = reason
    ? `A self-check of your changes found a problem: ${reason}.`
    : 'A self-check of your changes flagged a possible problem.'
  return (
    `${problem} Re-examine the files you changed against the original ` +
    'request, fix anything wrong or incomplete, then give your final answer. ' +
    'If the changes are actually correct, briefly explain why instead.'
  )
}

// extract the final verdict line, or return unknown when none matches
export function parseVerifyVerdict(
  text: string,
  editCount: number
): VerificationResult
{
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--)
  {
    const match = lines[i]!.match(VERDICT_PATTERN)
    if (!match) continue

    const status = match[1]!.toUpperCase() === 'PASS' ? 'pass' : 'fail'
    const reason = match[2]!
      .replace(REASON_LEAD_PATTERN, '')
      .replace(REASON_TAIL_PATTERN, '')
    return {
      status,
      reason: reason.length > 0 ? reason : undefined,
      editCount,
    }
  }

  return { status: 'unknown', editCount }
}
