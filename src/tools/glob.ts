// src/tools/glob.ts
// find files by name pattern via ripgrep

import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'
import {
  execRipgrep,
  NO_MATCHING_FILES_MESSAGE,
  planGlob,
  resolveRgSearchTarget,
  rgScopeArgs,
} from './ripgrep-utils.js'

const MAX_FILES = 100

export const globTool: Tool = {
  name: 'glob',
  description:
    'Find files by name/path glob pattern. Returns matching file paths sorted by modification time (newest first). Files skipped by ignore rules (.gitignore) are left out; pass an ignored folder or file as path to look there. Requires ripgrep (rg) to be installed.',
  subagentSafe: true,
  parallelSafe: true,
  // the path shows too, so an outside-workspace search names where it looks
  display: {
    label: 'Glob',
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
      pattern: {
        type: 'string',
        description:
          "Glob pattern to match files, relative to path (e.g., '**/*.ts', 'src/**/test*')",
      },
      path: {
        type: 'string',
        description: 'Directory to search in (default: working directory)',
      },
    },
    required: ['pattern'],
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const pattern = args.pattern as string
    if (typeof pattern !== 'string' || !pattern.trim())
    {
      return { output: '', error: 'glob requires a non-empty pattern' }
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

    const plan = planGlob(pattern, target)
    const rgArgs = [
      '--files',
      '--sortr=modified',
      ...plan.args,
      ...rgScopeArgs(target),
    ]

    // '--' ends rg options so a model-supplied path can never act as a flag
    if (target.searchPath !== '.') rgArgs.push('--', target.searchPath)

    return execRipgrep(rgArgs, NO_MATCHING_FILES_MESSAGE, {
      target,
      overridesIgnore: plan.overridesIgnore,
      signal: context?.signal,
      maxItems: MAX_FILES,
      label: 'files',
    })
  },
}
