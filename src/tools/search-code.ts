// src/tools/search-code.ts
// semantic code search backed by local Ollama embeddings

import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'
import { getCwd } from '../cwd.js'
import { DEFAULT_OLLAMA_HOST } from '../ollama/host.js'
import {
  buildIndexer,
  describeRetrievalFailure,
  type RetrievalDeps,
} from '../retrieval/build.js'
import { DEFAULT_LIMIT } from '../retrieval/indexer.js'
import {
  DEFAULT_EMBEDDING_MODEL,
  MAX_PROJECT_FILES,
  type IndexStats,
  type IndexStore,
  type SearchHit,
} from '../retrieval/types.js'
import { formatAttachedFileBlock } from '../utils/attached-file.js'
import { ollamaCommandHint } from '../utils/errors.js'

const MAX_SNIPPET_LINES = 12
const MAX_SNIPPET_CHARS = 1_200
const MAX_SKIPPED_PATHS_SHOWN = 3

function formatSnippet(text: string): string
{
  const lines = text.split('\n')
  const clippedLines = lines.slice(0, MAX_SNIPPET_LINES)
  let snippet = clippedLines.join('\n')

  if (lines.length > MAX_SNIPPET_LINES)
  {
    snippet += '\n...'
  }

  if (snippet.length > MAX_SNIPPET_CHARS)
  {
    snippet = snippet.slice(0, MAX_SNIPPET_CHARS).trimEnd() + '\n...'
  }

  return snippet
}

function formatHits(hits: SearchHit[]): string
{
  if (hits.length === 0)
  {
    return 'No semantically similar code chunks found.'
  }

  return hits
    .map((hit, index) =>
    {
      const location = `${hit.path}:${hit.startLine}-${hit.endLine}`
      const score = hit.score.toFixed(3)
      const label = `${index + 1}. ${location} (score ${score})`
      return formatAttachedFileBlock(label, formatSnippet(hit.text), {
        fence: 'text',
      })
    })
    .join('\n\n')
}

// say what the ranking never saw, so no hit is not read as no such code
function formatIndexGaps(stats: IndexStats | undefined): string
{
  const gaps: string[] = []
  if (stats?.truncated)
  {
    gaps.push(
      `only the first ${MAX_PROJECT_FILES} text files in path order are indexed`
    )
  }
  const skipped = stats?.skippedFiles ?? []
  if (skipped.length > 0)
  {
    const shown = skipped.slice(0, MAX_SKIPPED_PATHS_SHOWN).join(', ')
    const more = skipped.length > MAX_SKIPPED_PATHS_SHOWN ? ', ...' : ''
    gaps.push(
      `${skipped.length} ${skipped.length === 1 ? 'file is' : 'files are'} missing or out of date in the index (${shown}${more})`
    )
  }
  if (gaps.length === 0) return ''
  return `\n\n(Search is incomplete: ${gaps.join('; ')}. Use grep for the rest.)`
}

function formatSearchError(
  embeddingModel: string,
  message: string,
  missingModel: boolean,
  host: string
): string
{
  const base = `search_code failed while using embedding model ${embeddingModel}: ${message}`
  if (!missingModel) return base

  return `${base}. If the model is missing, run ${ollamaCommandHint('pull', embeddingModel, host)}.`
}

export function createSearchCodeTool(dependencies: RetrievalDeps = {}): Tool
{
  return {
    name: 'search_code',
    description:
      'Semantically search the current project for code related to a natural-language query. Returns ranked file chunks with line ranges.',
    subagentSafe: true,
    display: {
      label: 'Search Code',
      summarize: (args) => String(args.query ?? ''),
    },
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language description of the code to find',
        },
        topK: {
          type: 'number',
          description: `Number of ranked chunks to return (default ${DEFAULT_LIMIT})`,
        },
      },
      required: ['query'],
    },
    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult>
    {
      const query = (args.query as string | undefined)?.trim()
      if (!query)
      {
        return { output: '', error: 'search_code requires a non-empty query' }
      }

      // clamping and defaulting live in ProjectIndexer
      const topK = typeof args.topK === 'number' ? args.topK : undefined
      const cwd = context?.cwd ?? getCwd()
      const ollamaHost = context?.ollamaHost ?? DEFAULT_OLLAMA_HOST
      let embeddingModel = DEFAULT_EMBEDDING_MODEL
      let store: IndexStore | undefined

      try
      {
        const built = await buildIndexer(
          cwd,
          ollamaHost,
          context?.signal,
          dependencies
        )
        embeddingModel = built.embeddingModel
        store = built.store

        const { hits, stats } = await built.indexer.searchWithStats(query, topK)

        return { output: formatHits(hits) + formatIndexGaps(stats) }
      }
      catch (err)
      {
        const failure = describeRetrievalFailure(err, embeddingModel)
        return {
          output: '',
          error: formatSearchError(
            failure.embeddingModel,
            failure.message,
            failure.missingModel,
            ollamaHost
          ),
        }
      }
      finally
      {
        store?.close?.()
      }
    },
  }
}

export const searchCodeTool: Tool = createSearchCodeTool()
