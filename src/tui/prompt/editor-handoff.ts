// src/tui/prompt/editor-handoff.ts
// hand the prompt draft to an external $EDITOR process

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { childProcessEnv } from '../../utils/process.js'

export interface HandoffEnv
{
  VISUAL?: string
  EDITOR?: string
}

// VISUAL wins over EDITOR (POSIX convention); vi is the portable floor
export function resolveEditorCommand(env: HandoffEnv): string | null
{
  const visual = env.VISUAL?.trim()
  if (visual) return visual
  const editor = env.EDITOR?.trim()
  if (editor) return editor
  if (process.platform === 'win32') return null
  return 'vi'
}

// EDITOR may carry flags ('code -w'); a plain space split covers the common
// cases — quoted arguments in EDITOR are a documented limitation
export function splitEditorCommand(command: string): string[]
{
  return command.split(/\s+/).filter(Boolean)
}

const WAIT_FLAG_EDITOR_RE = /(?:code|(?:^|[\\/])(?:cursor|zed|subl))$/

export function buildEditorArgs(command: string, filePath: string): string[]
{
  // these launchers return at once w/o a "wait for close" flag, and the draft
  // file would be gone before the save; for others, users set the flag
  const parts = splitEditorCommand(command)
  const base = parts[0] ?? ''
  const needsWaitFlag = WAIT_FLAG_EDITOR_RE.test(base) && parts.length === 1
  return [...parts.slice(1), ...(needsWaitFlag ? ['-w'] : []), filePath]
}

// editors append a final newline; normalize CRLF/CR to LF and drop a single
// trailing newline on one-line drafts so Enter does not trigger paste confirm
export function normalizeEditorResult(text: string): string
{
  const normalized = text.replace(/\r\n?/g, '\n')
  const trimmed = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized
  return trimmed.includes('\n') ? normalized : trimmed
}

// an empty or unchanged result cancels: the caller keeps the pre-editor draft
export function shouldApplyEdit(
  original: string,
  edited: string | null
): boolean
{
  if (edited === null) return false
  if (!edited.trim()) return false
  return edited !== original
}

interface EditorOutcome
{
  text: string | null
  // the user emptied the file, which cancels on purpose
  empty?: boolean
}

// Ctrl+C in the editor also signals Coral: swap its listeners for a no-op, and
// return the call that puts them back in order
function ignoreSigint(): () => void
{
  const saved = process.rawListeners('SIGINT') as NodeJS.SignalsListener[]
  const ignore = () => undefined
  process.on('SIGINT', ignore)
  for (const listener of saved) process.removeListener('SIGINT', listener)

  return () =>
  {
    // a raw once() wrapper still removes itself after its first call
    for (const listener of saved) process.on('SIGINT', listener)
    process.removeListener('SIGINT', ignore)
  }
}

// * async so a running turn keeps streaming while the editor is open
async function runEditorOnce(filePath: string, command: string): Promise<void>
{
  const restoreSigint = ignoreSigint()
  try
  {
    await new Promise<void>((resolve, reject) =>
    {
      const child = spawn(
        splitEditorCommand(command)[0]!,
        buildEditorArgs(command, filePath),
        { env: childProcessEnv(), stdio: 'inherit' }
      )
      child.once('error', reject)
      child.once('exit', (status, signal) =>
      {
        if (status === 0) resolve()
        else reject(new Error(`Editor exited ${signal ?? status}.`))
      })
    })
  }
  finally
  {
    restoreSigint()
  }
}

// write the draft to a private temp file, open the user's editor on it, and
// read back whatever they saved; throws propagate to the caller's catch
export async function runInExternalEditor(
  draft: string,
  env: HandoffEnv = process.env
): Promise<EditorOutcome>
{
  const command = resolveEditorCommand(env)
  if (!command) return { text: null }

  const dir = mkdtempSync(join(tmpdir(), 'coral-edit-'))
  const filePath = join(dir, 'draft.md')
  try
  {
    writeFileSync(filePath, draft, 'utf-8')
    await runEditorOnce(filePath, command)
    const edited = normalizeEditorResult(readFileSync(filePath, 'utf-8'))
    if (!edited.trim()) return { text: null, empty: true }
    return { text: shouldApplyEdit(draft, edited) ? edited : null }
  }
  finally
  {
    rmSync(dir, { recursive: true, force: true })
  }
}
