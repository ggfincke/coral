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
      return `${pattern}${path}`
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
    const target = await resolveRgSearchTarget(
      args.path as string | undefined,
      context?.cwd,
      context?.allowOutsideWorkspace === true
    )
    if (target.error)
    {
      return { output: '', error: target.error }
    }
    const include = args.include as string | undefined
    const plan = include ? planGlob(include, target) : undefined
    const overridesIgnore = plan?.overridesIgnore === true

    const rgArgs = [
      '-n',
      '-H',
      `--max-columns=${MAX_LINE_BYTES}`,
      '--max-columns-preview',
      '--regexp',
      pattern,
      ...(plan?.args ?? []),
      ...rgScopeArgs(target),
    ]
    // a NUL after the path lets the ignore check read it safely
    if (overridesIgnore) rgArgs.push('--null')

    // '--' ends rg options so a model-supplied path can never act as a flag
    rgArgs.push('--', target.searchPath)

    const result = await execRipgrep(rgArgs, NO_MATCHES_MESSAGE, {
      target,
      overridesIgnore,
      signal: context?.signal,
      maxItems: MAX_RESULTS,
      label: 'matches',
    })
    if (result.error || !target.isProjectPath) return result

    return { output: normalizeProjectGrepOutput(result.output) }
  },
}
