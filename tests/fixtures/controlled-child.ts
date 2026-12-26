// tests/fixtures/controlled-child.ts
// publish readiness after the signal handler is installed, then wait for release

import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const marker = process.argv[2]!
process.on('SIGTERM', () =>
{
  writeFileSync(marker + '.terminated', 'SIGTERM')
  process.exit(0)
})
writeFileSync(marker + '.tmp', String(process.pid))
renameSync(marker + '.tmp', marker)

// a lost parent must never strand a live fixture
const deadline = Date.now() + 20_000
while (!existsSync(marker + '.release'))
{
  if (Date.now() >= deadline) process.exit(2)
  await delay(20)
}
writeFileSync(marker + '.finished', 'done')
