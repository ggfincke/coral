// src/utils/coral-home.ts
// resolve the user's home, the overrides under it & Coral's state directory

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

// * Node returns HOME as it is, & an empty or relative one would make the
// launch dir, so a cloned repo, the source of trusted settings
export function userHome(): string
{
  const home = homedir()
  if (isAbsolute(home)) return home
  throw new Error(
    `HOME must be an absolute path, not ${JSON.stringify(home)}. Set HOME, then retry.`
  )
}

// a relative override resolves against the home dir, never the launch dir. no
// shell expands ~ in a service file or JSON env block; a blank value is unset
export function resolveHomeOverride(
  override: string | undefined,
  fallback: string
): string
{
  if (!override?.trim()) return join(userHome(), fallback)
  if (isAbsolute(override)) return resolve(override)
  return resolve(userHome(), override.replace(/^~(?=\/|$)/, '.'))
}

export function coralHomePath(...segments: string[]): string
{
  return join(
    resolveHomeOverride(process.env.CORAL_HOME, '.coral'),
    ...segments
  )
}
