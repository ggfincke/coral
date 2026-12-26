// src/tui/prompt/file-suggestions.ts
// project file path suggestions for the @-mention picker

import { collectProjectFiles } from '../../shared/project-files.js'
import { isLikelyTextPath } from '../../shared/text-paths.js'

export const MAX_SUGGESTION_FILES = 5_000

export interface ProjectFileSuggestions
{
  readonly files: readonly string[]
  readonly truncated: boolean
}

// collect ignore-aware text-like paths without reading file contents; ask for
// one past the cap so callers know when the rest of the tree was left out
export async function collectProjectFileSuggestions(
  cwd: string,
  signal?: AbortSignal
): Promise<ProjectFileSuggestions>
{
  const files = await collectProjectFiles(cwd, {
    maxFiles: MAX_SUGGESTION_FILES + 1,
    includePath: isLikelyTextPath,
    signal,
  })
  signal?.throwIfAborted()
  const truncated = files.length > MAX_SUGGESTION_FILES
  return {
    files: files.slice(0, MAX_SUGGESTION_FILES).map((file) => file.path),
    truncated,
  }
}
