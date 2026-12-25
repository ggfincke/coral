// src/shared/ignored-entries.ts
// shared noisy project entries

const COMMON_IGNORED_PROJECT_ENTRIES = new Set([
  '.git',
  'node_modules',
  '.next',
  '.cache',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.DS_Store',
  '.idea',
  '.vscode',
  'coverage',
  '.nyc_output',
  '.turbo',
  '.parcel-cache',
])

// these names are noise even on a plain file: `.git` is one in a worktree or
// submodule. the other names above stand for folders
const IGNORED_FILE_NAMES = new Set(['.git', '.DS_Store'])

export function isIgnoredFileName(name: string): boolean
{
  return IGNORED_FILE_NAMES.has(name)
}

// return a copy so callers can extend the defaults safely
export function createIgnoredEntrySet(
  extra: Iterable<string> = []
): Set<string>
{
  return new Set([...COMMON_IGNORED_PROJECT_ENTRIES, ...extra])
}
