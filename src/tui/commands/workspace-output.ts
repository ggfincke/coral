// src/tui/commands/workspace-output.ts
// format semantic-index command progress and failures

import { style } from '../theme.js'
import { MAX_PROJECT_FILES, type IndexStats } from '../../retrieval/types.js'
import { ollamaCommandHint } from '../../utils/errors.js'
import { flattenUntrustedText } from '../../utils/untrusted-text.js'

const MAX_SKIPPED_PATHS_SHOWN = 3

export function formatIndexStart(cwd: string, force: boolean): string
{
  return force
    ? `Rebuilding semantic index for ${style('muted')(cwd)}…`
    : `Indexing ${style('muted')(cwd)}…`
}

export function formatIndexProgress(processed: number, total: number): string
{
  return style('muted')(`  embedded ${processed}/${total} files`)
}

// name a few skipped paths so a file missing from the index stays diagnosable;
// flattened, so a crafted name cannot add styled lines of its own
function formatSkippedFiles(paths: string[]): string
{
  if (paths.length === 0) return ''
  const shown = paths
    .slice(0, MAX_SKIPPED_PATHS_SHOWN)
    .map(flattenUntrustedText)
    .join(', ')
  const more =
    paths.length > MAX_SKIPPED_PATHS_SHOWN
      ? `, +${paths.length - MAX_SKIPPED_PATHS_SHOWN} more`
      : ''
  const noun = paths.length === 1 ? 'file' : 'files'
  return `\nSkipped ${paths.length} ${noun} (unreadable, still changing, over 512 KiB, UTF-16, or refused by the embedding model): ${shown}${more}`
}

export function formatIndexResult(stats: IndexStats): string
{
  const limit = stats.truncated
    ? `\nOnly the first ${MAX_PROJECT_FILES} text files in path order are indexed; the rest are left out`
    : ''
  const skipped = formatSkippedFiles(stats.skippedFiles) + limit
  if (stats.totalFiles === 0) return `No indexable files found${skipped}`
  if (stats.embeddedFiles === 0)
  {
    return `Index already up to date (${stats.totalFiles} files)${skipped}`
  }
  return `Indexed ${stats.embeddedFiles}/${stats.totalFiles} files · ${stats.chunks} chunks${skipped}`
}

export function formatIndexError(
  embeddingModel: string,
  message: string,
  missingModel = false,
  host?: string
): string
{
  const base = `Index build failed (embedding model ${embeddingModel}): ${message}`
  if (!missingModel) return base
  return `${base}\nIf the model is missing, run ${ollamaCommandHint('pull', embeddingModel, host)}.`
}
