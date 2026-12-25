// tests/agent/loop/doom-loop.test.ts
// stuck-loop detection — repeated calls & repeated errors

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { DoomLoopDetector } from '../../../src/agent/loop/doom-loop.js'
import { pruneToolResults } from '../../../src/agent/state/compaction.js'
import type { OllamaMessage } from '../../../src/types/inference.js'

test('trips on the same call repeated to the threshold', () =>
{
  const d = new DoomLoopDetector()
  assert.equal(d.record('read_file', { path: 'a.ts' }), null)
  assert.equal(d.record('read_file', { path: 'a.ts' }), null)
  const trip = d.record('read_file', { path: 'a.ts' })
  assert.equal(trip?.kind, 'repeat-call')
  assert.equal(trip?.detail, 'read_file')
  assert.equal(trip?.count, 3)
})

test('distinct calls never trip', () =>
{
  const d = new DoomLoopDetector()
  assert.equal(d.record('read_file', { path: 'a.ts' }), null)
  assert.equal(d.record('read_file', { path: 'b.ts' }), null)
  assert.equal(d.record('grep', { pattern: 'x' }), null)
  assert.equal(d.record('read_file', { path: 'c.ts' }), null)
})

test('signature ignores argument key order', () =>
{
  const d = new DoomLoopDetector()
  d.record('edit_file', { path: 'a.ts', old: 'x', new: 'y' })
  d.record('edit_file', { new: 'y', path: 'a.ts', old: 'x' })
  const trip = d.record('edit_file', { old: 'x', new: 'y', path: 'a.ts' })
  assert.equal(trip?.kind, 'repeat-call')
})

test('trips on the same error across different calls', () =>
{
  const d = new DoomLoopDetector()
  const err = 'old_string not found in file'
  assert.equal(d.record('edit_file', { path: 'a.ts' }, err), null)
  assert.equal(d.record('edit_file', { path: 'b.ts' }, err), null)
  const trip = d.record('edit_file', { path: 'c.ts' }, err)
  assert.equal(trip?.kind, 'repeat-error')
  assert.equal(trip?.count, 3)
  assert.ok(trip?.detail.includes('old_string'))
})

test('reset clears the window so a fresh streak is needed', () =>
{
  const d = new DoomLoopDetector()
  d.record('read_file', { path: 'a.ts' })
  d.record('read_file', { path: 'a.ts' })
  d.reset()
  assert.equal(d.record('read_file', { path: 'a.ts' }), null)
  assert.equal(d.record('read_file', { path: 'a.ts' }), null)
  assert.ok(d.record('read_file', { path: 'a.ts' }))
})

// history holding one answered read_file round per call
function readRounds(count: number): OllamaMessage[]
{
  return Array.from({ length: count }, (): OllamaMessage[] => [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
      ],
    },
    { role: 'tool', content: 'body '.repeat(40), tool_name: 'read_file' },
  ]).flat()
}

test('rereading a pruned result is not a loop until it doubles the threshold', () =>
{
  const d = new DoomLoopDetector()
  const read = () => d.record('read_file', { path: 'a.ts' })
  for (let call = 1; call <= 5; call++)
  {
    assert.equal(read(), null, `call ${call}`)
    d.noteCompaction(pruneToolResults(readRounds(call), 0).prunedMessages)
  }
  assert.equal(read()?.count, 6)
})

test('a result that survives compaction still counts as seen', () =>
{
  const d = new DoomLoopDetector()
  const read = () => d.record('read_file', { path: 'a.ts' })
  read()
  read()
  // the older of two results is pruned, so only the newer one counts
  d.noteCompaction(pruneToolResults(readRounds(2), 1).prunedMessages)
  assert.equal(read(), null)
  assert.ok(read())
})

test('a spaced-out loop over pruned results still ends', () =>
{
  const d = new DoomLoopDetector()
  let trippedAt = 0
  for (let call = 1; call <= 100 && trippedAt === 0; call++)
  {
    // reread one file every fourth call, pruning its result each time
    const path = call % 4 === 1 ? 'a.ts' : `other-${call}.ts`
    if (d.record('read_file', { path })) trippedAt = call
    d.noteCompaction([])
  }
  assert.equal(trippedAt, 21)
})
