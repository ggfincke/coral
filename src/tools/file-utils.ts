// src/tools/file-utils.ts
// shared file-read helpers with size guards

import { createHash } from 'node:crypto'
import type { ToolResult } from './tool.js'
import {
  readRequiredTextFile,
  type TextFileReadFailure,
  type TextFileReadOptions,
} from '../utils/file-read.js'

// success result from readFileGuarded
export interface FileContent
{
  ok: true
  path: string
  content: string
  // invalid UTF-8 bytes were replaced w/ U+FFFD while decoding
  lossy?: true
}

// failure result from readFileGuarded
export interface FileError
{
  ok: false
  path: string
  reason: TextFileReadFailure['reason']
  result: ToolResult
}

export interface GuardedReadOptions extends TextFileReadOptions
{
  action?: 'read' | 'edit'
  bashAvailable?: boolean
}

export function fileContentHash(content: string): string
{
  return createHash('sha256').update(content, 'utf-8').digest('hex')
}

// refuse when a file changed between an approval preview and execution
export function previewMismatchError(
  action: 'write' | 'edit',
  path: string,
  existed: boolean,
  content: string,
  previewHash: string | null | undefined
): string | null
{
  if (previewHash === undefined) return null
  const current = existed ? fileContentHash(content) : null
  if (current === previewHash) return null
  return `Refusing to ${action} ${path}: file changed since the preview.`
}

// tailor oversized-file guidance to the caller's action & available tools
function formatOversizedError(
  message: string,
  action: 'read' | 'edit',
  bashAvailable?: boolean
): string
{
  if (action === 'edit')
  {
    if (bashAvailable === true)
    {
      return `${message}. edit_file cannot modify files above this limit; use bash for targeted changes.`
    }
    if (bashAvailable === false)
    {
      return `${message}. edit_file cannot modify files above this limit.`
    }
    return `${message}. edit_file cannot modify files above this limit; use bash if it is available.`
  }
  if (bashAvailable === true)
  {
    return `${message}. Use grep to find the lines you need, or bash w/ head/tail to read a portion.`
  }
  if (bashAvailable === false)
  {
    return `${message}. Use grep to find the lines you need.`
  }
  return `${message}. Use grep to find the lines you need, or bash w/ head/tail if it is available.`
}

// read a file with a size guard to prevent loading huge files into memory
export async function readFileGuarded(
  rawPath: string,
  options: GuardedReadOptions = {}
): Promise<FileContent | FileError>
{
  const result = await readRequiredTextFile(rawPath, options)
  if (result.ok) return result
  const error =
    result.reason === 'oversized'
      ? formatOversizedError(
          result.message,
          options.action ?? 'read',
          options.bashAvailable
        )
      : result.message
  return {
    ok: false,
    path: result.path,
    reason: result.reason,
    result: { output: '', error },
  }
}

// explain why a write tool leaves a non-UTF-8 file untouched
export function formatNotUtf8Refusal(
  action: string,
  path: string,
  bashAvailable?: boolean
): string
{
  const base =
    `Refusing to ${action} ${path}: file is not valid UTF-8, and rewriting ` +
    `it as text would replace its invalid bytes.`
  if (bashAvailable === false) return base
  if (bashAvailable === true) return `${base} Use bash for this file.`
  return `${base} Use bash if it is available.`
}
