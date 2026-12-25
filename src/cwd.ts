// src/cwd.ts
// working-directory state and path resolution

import { resolve } from 'node:path'

let cwd = process.cwd()

export function getCwd(): string
{
  return cwd
}

// update the active working directory
export function setCwd(dir: string): void
{
  cwd = resolve(dir)
}

// one normalized absolute path, so a policy check & the tool never see two
// spellings of a path that holds '..'
export function resolvePath(p: string, baseCwd = cwd): string
{
  return resolve(baseCwd, p)
}
