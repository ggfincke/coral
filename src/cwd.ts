// src/cwd.ts
// working-directory state and path resolution

import { resolve } from 'node:path'

// read on first use, since process.cwd() throws in a deleted folder & a valid
// -C needs no launch folder
let cwd: string | undefined

export function getCwd(): string
{
  return (cwd ??= process.cwd())
}

// update the active working directory
export function setCwd(dir: string): void
{
  cwd = resolve(dir)
}

// one normalized absolute path, so a policy check & the tool never see two
// spellings of a path that holds '..'
export function resolvePath(p: string, baseCwd = getCwd()): string
{
  return resolve(baseCwd, p)
}
