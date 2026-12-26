// src/utils/agents-home.ts
// resolve the shared Agents directory

import { join } from 'node:path'
import { resolveHomeOverride } from './coral-home.js'

export function agentsHomePath(...segments: string[]): string
{
  return join(
    resolveHomeOverride(process.env.AGENTS_HOME, '.agents'),
    ...segments
  )
}
