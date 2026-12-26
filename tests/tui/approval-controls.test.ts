// tests/tui/approval-controls.test.ts
// approval prompts show every byte that will run and name what a call touches

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import stripAnsi from 'strip-ansi'
import { isPersistentGrantEligible } from '../../src/runtime/interactive-session.js'
import { allTools } from '../../src/tools/registry.js'
import { ToolCatalog } from '../../src/tools/catalog.js'
import { computeDiff } from '../../src/utils/diff.js'
import {
  buildApprovalContent,
  promptBoxMinRows,
  renderPromptBox,
  type ApprovalScope,
} from '../../src/tui/run/approval-box.js'

const catalog = new ToolCatalog({ trustedTools: allTools })
const HIDDEN_WARNING = /control or invisible characters/

test('approval keys and warnings describe the grant available for each scope', () =>
{
  function approval(
    toolName: string,
    args: Record<string, unknown>,
    scope: ApprovalScope = {}
  )
  {
    const presentation = catalog.presentationFor(toolName, args)
    const persistable = isPersistentGrantEligible({
      toolName,
      presentation,
      ...scope,
    })
    const content = buildApprovalContent(
      toolName,
      args,
      140,
      undefined,
      undefined,
      presentation,
      { ...scope, persistable }
    )
    return {
      keys: content.choices.map(({ key }) => key),
      text: stripAnsi(renderPromptBox(content, 140, 40, 0).lines.join('\n')),
    }
  }

  const protectedWrite = approval(
    'write_file',
    { path: '.git/config' },
    {
      protectedPath: true,
    }
  )
  assert.deepEqual(protectedWrite.keys, ['y', 'n'])
  assert.match(protectedWrite.text, /this call only, protected path/)
  assert.match(protectedWrite.text, /no grant covers it/)

  const outside = approval(
    'write_file',
    { path: '../outside.txt' },
    { promoted: true }
  )
  assert.deepEqual(outside.keys, ['y', 'a', 'n'])
  assert.match(outside.text, /this call only, outside the workspace/)
  assert.match(
    outside.text,
    /write_file on outside-workspace paths only, for this session/
  )

  const inside = approval('write_file', { path: 'notes.txt' })
  assert.deepEqual(inside.keys, ['y', 'a', 'p', 'n'])
  assert.match(inside.text, /outside paths still ask/)
  assert.match(
    approval('bash', { command: 'ls' }).text,
    /bash with any arguments for this session/
  )
})

test('a pre-escaped path stays in the body and its raw bytes trigger a warning', () =>
{
  const args = { path: 'safe\u202e.txt' }
  const content = buildApprovalContent(
    'read_file',
    args,
    120,
    undefined,
    undefined,
    catalog.presentationFor('read_file', args)
  )
  const title = stripAnsi(content.titleLines.join('\n'))
  assert.doesNotMatch(title, /safe/)
  assert.match(title, HIDDEN_WARNING)
  assert.equal(stripAnsi(content.bodyLines.join('\n')), 'safe\\u{202e}.txt')
})

test('minimum approval height pins the warning and grants while a diff scrolls', () =>
{
  const args = {
    path: 'notes.txt',
    content: 'hidden\u200btext\n' + 'more\n'.repeat(20) + 'last\n',
  }
  const diff = computeDiff('', args.content)
  assert.ok(diff)
  for (const width of [40, 100])
  {
    const content = buildApprovalContent(
      'write_file',
      args,
      width,
      diff,
      undefined,
      catalog.presentationFor('write_file', args),
      { persistable: true }
    )
    const title = stripAnsi(content.titleLines.join(' '))
    assert.match(title, HIDDEN_WARNING)
    const height = promptBoxMinRows(content, width)
    const first = renderPromptBox(content, width, height, 0)
    assert.ok(first.maxOffset > 0)
    assert.equal(first.pageSize, 1)
    assert.match(stripAnsi(first.lines.join('\n')), /1-1(?: of |\/)\d+/)
    const last = renderPromptBox(content, width, height, first.maxOffset)
    for (const view of [first, last])
    {
      assert.ok(view.lines.length <= height)
      // warning text can wrap mid-word between the two panel edges
      const text = view.lines
        .map((row) => stripAnsi(row).replace(/^│|│$/g, '').trim())
        .join(' ')
      assert.match(text, /Allow write_file\?/)
      assert.ok(text.replace(/\s/g, '').includes(title.replace(/\s/g, '')))
      assert.match(text, /\by\b\)?\s+approve/)
      assert.match(text, /\ba\b\)?\s+allow always \(session\)/)
      assert.match(text, /\bp\b\)?\s+allow always \(workspace\)/)
      assert.match(text, /\bn\b\)?\s+reject/)
    }
    assert.match(stripAnsi(first.lines.join('\n')), /notes\.txt/)
    assert.match(stripAnsi(last.lines.join('\n')), /last/)
  }
})

test('a CRLF diff only warns and escapes a stray carriage return', () =>
{
  for (const content of ['one\r\ntwo\r\n', 'one\rhidden\r\ntwo\r\n'])
  {
    const diff = computeDiff('', content)
    assert.ok(diff)
    const text = approvalText(
      'write_file',
      { path: 'notes.txt', content },
      diff
    )
    assert.match(text, /two/)
    assert.doesNotMatch(text, /two\\x0d/)
    if (content.includes('hidden'))
    {
      assert.match(text, HIDDEN_WARNING)
      assert.match(text, /one\\x0dhidden/)
    }
    else assert.doesNotMatch(text, HIDDEN_WARNING)
  }
})

function approvalText(
  toolName: string,
  args: Record<string, unknown>,
  diff?: string
): string
{
  const content = buildApprovalContent(
    toolName,
    args,
    120,
    diff,
    undefined,
    catalog.presentationFor(toolName, args)
  )
  return stripAnsi(renderPromptBox(content, 120, 200, 0).lines.join('\n'))
}

test('OSC-wrapped bash text stays visible on the approval prompt', () =>
{
  const text = approvalText('bash', {
    command: 'ls\u001b]; rm -rf x; :\u0007',
  })
  assert.match(text, /rm -rf x/)
  assert.match(text, /ls\\x1b\]; rm -rf x; :\\x07/)
  assert.match(text, HIDDEN_WARNING)
  assert.ok(!text.includes('\u001b]'))
})

test('a write_file diff with an OSC-wrapped line shows every added line', () =>
{
  const content = 'echo ok \u001b]\necho hidden-line\n: \u0007\necho done\n'
  const diff = computeDiff('', content)
  assert.ok(diff)
  const text = approvalText('write_file', { path: 'setup.sh', content }, diff)
  for (const line of ['echo ok', 'echo hidden-line', ': \\x07', 'echo done'])
  {
    assert.ok(text.includes(line), `missing ${line}`)
  }
  assert.match(text, HIDDEN_WARNING)
})

test('a multi-line command with tabs renders unchanged and without a warning', () =>
{
  const command = 'for f in *.ts\ndo\n\techo "$f"\ndone'
  const content = buildApprovalContent(
    'bash',
    { command },
    120,
    undefined,
    undefined,
    catalog.presentationFor('bash', { command })
  )
  assert.equal(stripAnsi(content.bodyLines.join('\n')), `$ ${command}`)
  assert.doesNotMatch(stripAnsi(content.titleLines.join('\n')), HIDDEN_WARNING)
})

test('approval summaries name the glob path and every git_add path', () =>
{
  assert.match(
    approvalText('glob', { pattern: '**/*.pem', path: '/etc/ssl' }),
    /\*\*\/\*\.pem \/etc\/ssl/
  )
  assert.match(
    approvalText('git_add', { paths: '["secrets.env","b.txt"]' }),
    /secrets\.env, b\.txt/
  )
})
