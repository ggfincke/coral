// src/tools/grep.ts
// search file contents by regex pattern via ripgrep

import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'
import {
  execRipgrep,
  NO_MATCHES_MESSAGE,
  planGlob,
  resolveRgSearchTarget,
  rgScopeArgs,
} from './ripgrep-utils.js'

const MAX_RESULTS = 200
// longer lines (minified bundles, one-line JSON) show only their start
const MAX_LINE_BYTES = 2000
// a pattern that names CR itself already says how to treat it
const NAMES_CR_RE = /\r|\\r|\\(?:x|u|U)(?:0*d(?![\da-f])|\{0*d\})/i

function normalizeProjectGrepOutput(output: string): string
{
  return output.replace(/(^|\n)\.\//g, '$1')
}

export const grepTool: Tool = {
  name: 'grep',
  description:
    'Search file contents by regex pattern. Returns matching lines w/ file paths & line numbers. Files skipped by ignore rules (.gitignore) are left out; pass an ignored folder or file as path to search it. Requires ripgrep (rg) to be installed.',
  subagentSafe: true,
  parallelSafe: true,
  display: {
    label: 'Search',
    summarize: (args) =>
    {
      const pattern = String(args.pattern ?? '')
      const path = args.path ? ` ${String(args.path)}` : ''
      const include = args.include ? ` (${String(args.include)})` : ''
      return `${pattern}${path}${include}`
    },
  },
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regex pattern to search for' },
      path: {
        type: 'string',
        description: 'Directory to search in (default: working directory)',
      },
      include: {
        type: 'string',
        description:
          "Glob pattern to filter files, relative to path (e.g., '*.ts', '*.{js,jsx}')",
      },
    },
    required: ['pattern'],
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const pattern = args.pattern as string
    const include = args.include as string | undefined
    if (include !== undefined && !include.trim())
    {
      return {
        output: '',
        error: 'grep include must be a non-empty glob pattern',
      }
    }
    const target = await resolveRgSearchTarget(
      args.path as string | undefined,
      context?.cwd,
      context?.allowOutsideWorkspace === true
    )
    if (target.error)
    {
      return { output: '', error: target.error }
    }
    const plan = include ? planGlob(include, target) : undefined
    const overridesIgnore = plan?.overridesIgnore === true

    const search = (regex: string) =>
      execRipgrep(
        [
          '-n',
          '-H',
          '--sort=path',
          `--max-columns=${MAX_LINE_BYTES}`,
          '--max-columns-preview',
          '--regexp',
          regex,
          ...(plan?.args ?? []),
          ...rgScopeArgs(target),
          // a NUL after the path lets the ignore check read it safely
          ...(overridesIgnore ? ['--null'] : []),
          // '--' ends rg options so a model-supplied path is never a flag
          '--',
          target.searchPath,
        ],
        NO_MATCHES_MESSAGE,
        {
          target,
          overridesIgnore,
          signal: context?.signal,
          maxItems: MAX_RESULTS,
          label: 'matches',
        }
      )
    // (?R) lets '$' match before CRLF. rg 13 does not know the flag, and a
    // broken pattern should be quoted w/o it, so a regex error runs again
    const crlf = pattern.includes('$') && !NAMES_CR_RE.test(pattern)
    let result = await search(crlf ? `(?R)${pattern}` : pattern)
    if (crlf && /regex/i.test(result.error ?? ''))
      result = await search(pattern)
    if (result.error || !target.isProjectPath) return result

    return { output: normalizeProjectGrepOutput(result.output) }
  },
}
