// tests/tools/grep-output-cap.test.ts
// grep pages a match stream larger than the old 5 MiB buffer instead of failing

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GrepStream } from '../../src/tools/grep-stream.js'
import { grepTool } from '../../src/tools/grep.js'

const hasRipgrep = spawnSync('rg', ['--version']).status === 0

test(
  'grep over more than 5 MiB of matches returns the first 200 and the total',
  { skip: !hasRipgrep },
  async () =>
  {
    const dir = mkdtempSync(join(tmpdir(), 'coral-grep-cap-'))
    try
    {
      const lineCount = 120_000
      const line = `needle ${'x'.repeat(50)}\n`
      writeFileSync(join(dir, 'big.txt'), line.repeat(lineCount))

      const result = await grepTool.execute(
        { pattern: 'needle' },
        {
          cwd: dir,
          ollamaHost: 'http://localhost:11434',
          allowOutsideWorkspace: false,
        }
      )

      assert.equal(result.error, undefined)
      const lines = result.output.split('\n')
      assert.equal(
        lines.filter((row) => row.startsWith('big.txt:')).length,
        200
      )
      assert.match(
        result.output,
        new RegExp(`Showing 200 of ${lineCount} matches`)
      )
    }
    finally
    {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

test('match windows survive split Unicode, NUL fields, a binary notice and missing EOF column', () =>
{
  const rows: string[] = []
  const stream = new GrepStream((line) => rows.push(line))
  const before = '🌊'.repeat(1200) + '界'
  const text = before + 'needle' + '水'.repeat(900)
  const chunks = Buffer.from(
    [
      'src:one',
      '20',
      String(Buffer.byteLength(before) + 1),
      text + '\r\nignored: binary file matches\nlast',
      '1',
      '12345',
    ].join('\0')
  )
  for (const byte of chunks) stream.append(Buffer.of(byte))
  stream.end()
  assert.match(rows[0]!, /^src:one:20:….*needle.*…$/)
  assert.doesNotMatch(rows[0]!, /�/)
  assert.ok(
    Buffer.byteLength(rows[0]!.slice('src:one:20:…'.length, -1)) <= 2000
  )
  assert.deepEqual(rows.slice(1), [
    'ignored: binary file matches',
    'last:1:12345',
  ])
})

test(
  'grep includes late matches within the global output budget and filters ignored binaries',
  { skip: !hasRipgrep },
  async (t) =>
  {
    const dir = mkdtempSync(join(tmpdir(), 'coral-grep-lines-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, '.ignore'), 'ignored.txt\n')
    writeFileSync(join(dir, 'ignored.txt'), 'needle\n\0binary')
    writeFileSync(
      join(dir, 'lines.txt'),
      ('🍎'.repeat(1500) + 'needle' + '水'.repeat(800) + '\r\n').repeat(45)
    )
    const result = await grepTool.execute(
      { pattern: 'needle', include: '*.txt' },
      {
        cwd: dir,
        ollamaHost: 'http://localhost:11434',
        allowOutsideWorkspace: false,
      }
    )
    assert.equal(result.error, undefined)
    assert.match(result.output, /^lines.txt:1:….*needle.*…/u)
    assert.doesNotMatch(result.output, /ignored\.txt|�/u)
    assert.ok(result.output.length <= 40000)
  }
)
