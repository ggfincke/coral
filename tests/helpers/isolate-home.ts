// tests/helpers/isolate-home.ts
// preload that points each test process at an empty home, a clean env & a fixed git identity

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolateFixtureEnv } from './fixture-env.js'

// a developer's ~/.coral.json, ~/.agents & global git hooks must not reach tests
const home = mkdtempSync(join(tmpdir(), 'coral-test-home-'))
const gitConfig = join(home, '.gitconfig')
mkdirSync(join(home, '.config'))
writeFileSync(
  gitConfig,
  '[user]\n\tname = Coral Test\n\temail = test@coral.dev\n'
)

isolateFixtureEnv(home)

process.on('exit', () => rmSync(home, { recursive: true, force: true }))
