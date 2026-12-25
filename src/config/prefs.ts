// src/config/prefs.ts
// mutable user preference persistence

import { readFileSync } from 'node:fs'
import { coralHomePath } from '../utils/coral-home.js'
import { ensureParentDir } from '../utils/fs.js'
import { isPlainObject } from '../utils/guards.js'
import {
  readJsonObjectFile,
  tryParseJson,
  writeUserJsonFile,
} from '../utils/json.js'

export interface Prefs
{
  theme?: string
  // modal editing preference persisted by /vim
  vim?: boolean
  // bell + OSC 9 nudges on turn settle / approval prompts (default on)
  notifications?: boolean
  // raw {action, chord} overrides validated at consumption time
  keybindings?: unknown
}

// expected JSON type of each typed field; keybindings validate at consumption
const PREF_FIELD_TYPES = {
  theme: 'string',
  vim: 'boolean',
  notifications: 'boolean',
} as const

function stripInvalidPrefFields(prefs: Record<string, unknown>): Prefs
{
  for (const [key, type] of Object.entries(PREF_FIELD_TYPES))
  {
    if (Object.hasOwn(prefs, key) && typeof prefs[key] !== type)
      delete prefs[key]
  }
  return prefs as Prefs
}

// read prefs.json for writing; the file is hand-edited, so a syntax error or
// non-object JSON must throw instead of silently overwriting user bindings
function readExistingPrefsForSave(path: string): Record<string, unknown>
{
  let text: string
  try
  {
    text = readFileSync(path, 'utf-8')
  }
  catch (error)
  {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed = tryParseJson(text)
  if (!isPlainObject(parsed))
  {
    throw new Error(
      `${path} is not a valid JSON object; fix or remove it first`
    )
  }
  return parsed
}

// load preferences, treating a missing or corrupt file as empty and dropping
// hand-edited fields of the wrong type
export function loadPrefs(): Prefs
{
  return stripInvalidPrefFields(
    readJsonObjectFile(coralHomePath('prefs.json')) ?? {}
  )
}

// merge a patch into disk preferences and return the result
export function savePrefs(patch: Partial<Prefs>): Prefs
{
  const path = coralHomePath('prefs.json')
  const existing = stripInvalidPrefFields(readExistingPrefsForSave(path))
  const next = { ...existing, ...patch }
  ensureParentDir(path)
  // the file may be a link into a dotfiles folder, which keeps its own mode
  writeUserJsonFile(path, next)
  return next
}
