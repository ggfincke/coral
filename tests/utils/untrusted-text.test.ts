// tests/utils/untrusted-text.test.ts
// terminal sanitization & visible escapes for approval text

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  hasHiddenControls,
  revealUntrustedText,
  sanitizeUntrustedText,
} from '../../src/utils/untrusted-text.js'

test('approval escapes and warnings distinguish invisible text from emoji and CRLF', () =>
{
  for (const [raw, shown, warn] of [
    ['a\u202eb', 'a\\u{202e}b', true],
    ['a\u200bb', 'a\\u{200b}b', true],
    ['a\u200db', 'a\\u{200d}b', true],
    ['a\ufe0fb', 'a\\u{fe0f}b', true],
    ['👩‍💻', '👩‍💻', false],
    ['❤️', '❤️', false],
    ['a\r\nb\r\n', 'a\nb\n', false],
    ['a\r', 'a\\x0d', true],
  ] as const)
  {
    assert.equal(revealUntrustedText(raw), shown, shown)
    assert.equal(hasHiddenControls(raw), warn, shown)
  }
})

test('unterminated OSC starts sanitize in linear time', () =>
{
  const hostile = '\x1b]'.repeat(50_000)
  const started = performance.now()
  const sanitized = sanitizeUntrustedText(hostile)
  const elapsed = performance.now() - started
  // the regex path took over a second here; linear scanning takes a few ms
  assert.ok(elapsed < 250, `took ${elapsed.toFixed(1)} ms`)
  assert.equal(sanitized, ']'.repeat(50_000))
  assert.equal(sanitizeUntrustedText('a\x1b]0;title\x07b\x1b[31mc'), 'abc')
})
