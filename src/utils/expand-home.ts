// src/utils/expand-home.ts
// expand a typed leading ~ to the user's home directory

import { join, sep } from 'node:path'
import { userHome } from './coral-home.js'

// a leading ~ or ~/ in a typed path means the home directory, as in a shell
export function expandHome(path: string): string
{
  if (path === '~') return userHome()
  if (path.startsWith('~/') || path.startsWith(`~${sep}`))
    return join(userHome(), path.slice(2))
  return path
}
