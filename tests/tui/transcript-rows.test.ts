// tests/tui/transcript-rows.test.ts
// tool output pairing, transcript row geometry & linked path labels

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import stripAnsi from 'strip-ansi'
import {
  buildCommittedTranscript,
  buildLiveTranscript,
  buildTranscriptLayout,
  buildTranscriptLines,
} from '../../src/tui/transcript/transcript.js'
import type { OutputBlock } from '../../src/tui/transcript/types.js'
import { visibleWidth } from '../../src/tui/wrap.js'

function rowsFor(block: OutputBlock, width: number, cwd?: string): string[]
{
  return buildTranscriptLines({ blocks: [block], streaming: '', width, cwd })
}

test('reversed results follow their parallel calls and a standalone diff stays last', () =>
{
  const blocks: OutputBlock[] = [
    {
      type: 'tool_call',
      toolName: 'edit_file',
      args: { path: 'a.ts' },
      callId: 1,
      status: 'success',
    },
    {
      type: 'tool_call',
      toolName: 'bash',
      args: { command: 'npm test' },
      callId: 2,
      status: 'error',
    },
    {
      type: 'tool_result',
      toolName: 'bash',
      content: 'test failed',
      callId: 2,
      isError: true,
    },
    { type: 'diff', unified: '@@ -1 +1 @@\n-oldA\n+newA', callId: 1 },
    { type: 'diff', unified: '@@ -1 +1 @@\n-looseOld\n+looseNew' },
  ]
  const lines = buildTranscriptLines({ blocks, streaming: '', width: 100 })
  assert.deepEqual(
    stripAnsi(lines.join('\n')).match(
      /a\.ts|newA|npm test|test failed|looseNew/g
    ),
    ['a.ts', 'newA', 'npm test', 'test failed', 'looseNew']
  )
})

test('a reused call id pairs with the latest call even across a notice', () =>
{
  for (const notice of [false, true])
  {
    const blocks: OutputBlock[] = [
      {
        type: 'tool_call',
        toolName: 'read_file',
        args: { path: 'first.ts' },
        callId: 0,
        status: 'success',
      },
      {
        type: 'tool_call',
        toolName: 'read_file',
        args: { path: 'second.ts' },
        callId: 0,
        status: 'success',
      },
    ]
    if (notice) blocks.push({ type: 'system', content: 'notice' })
    blocks.push({
      type: 'tool_result',
      toolName: 'read_file',
      content: 'second-body',
      callId: 0,
    })
    const lines = buildTranscriptLines({ blocks, streaming: '', width: 100 })
    assert.deepEqual(
      stripAnsi(lines.join('\n')).match(
        /first\.ts|second\.ts|second-body|notice/g
      ),
      ['first.ts', 'second.ts', 'second-body', ...(notice ? ['notice'] : [])]
    )
  }
})

test('a completed sibling stays visible once in the live tail of a pending batch', () =>
{
  const blocks: OutputBlock[] = [
    { type: 'user', content: 'begin' },
    {
      type: 'tool_call',
      toolName: 'bash',
      args: { command: 'slow' },
      callId: 1,
    },
    {
      type: 'tool_call',
      toolName: 'read_file',
      args: { path: 'fast.ts' },
      callId: 2,
      status: 'success',
    },
    {
      type: 'tool_result',
      toolName: 'read_file',
      content: 'fast-body',
      callId: 2,
    },
  ]
  const options = { blocks, streaming: '', width: 100 }
  const committed = buildCommittedTranscript(options)
  assert.equal(committed.blockCount, 1)
  const live = buildLiveTranscript(options, committed.blockCount)
  const layout = buildTranscriptLayout(options)
  assert.deepEqual(layout.lines, [...committed.lines, ...live.lines])
  assert.deepEqual(
    stripAnsi(layout.lines.join('\n')).match(/begin|slow|fast\.ts|fast-body/g),
    ['begin', 'slow', 'fast.ts', 'fast-body']
  )
  assert.match(stripAnsi(live.lines.join('\n')), /fast-body/)
})

test('tab-indented diff rows fit the width w/o spurious wrap rows', () =>
{
  const unified = [
    '@@ -1,3 +1,3 @@',
    ' func main() {',
    '-\tfmt.Println("old")',
    '+\tfmt.Println("new")',
    ' }',
  ].join('\n')
  const rows = rowsFor({ type: 'diff', unified }, 80)
  const content = rows.filter((row) => /^ +\d/.test(stripAnsi(row)))
  assert.equal(content.length, 4)
  for (const row of rows) assert.ok(visibleWidth(row) <= 80)
})

test('tool result continuation rows keep their indent for tabs & wide text', () =>
{
  const content = `\t\t\t\t${'x'.repeat(60)}\n${'漢'.repeat(50)}\nnext line`
  const rows = rowsFor({ type: 'tool_result', toolName: 'bash', content }, 80)
  for (const row of rows.filter((line) => stripAnsi(line).trim()))
  {
    assert.match(stripAnsi(row), /^ {6}/)
    assert.ok(visibleWidth(row) <= 80)
  }
})

test('linked path labels keep `$` patterns literal', (t) =>
{
  process.env.CORAL_HYPERLINKS = '1'
  t.after(() =>
  {
    delete process.env.CORAL_HYPERLINKS
  })
  const rows = rowsFor(
    {
      type: 'tool_call',
      toolName: 'read_file',
      args: { path: 'src/a$&b.ts' },
      status: 'recorded',
    },
    120,
    '/tmp/ws'
  )
  const text = stripAnsi(rows.join('\n'))
  assert.equal(text.split('src/a$&b.ts').length - 1, 1)
  assert.ok(!text.includes('asrc'))
})
