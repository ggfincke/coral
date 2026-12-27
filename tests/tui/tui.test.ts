// tests/tui/tui.test.ts
// tests for major TUI transcript behavior

import { toInputEvent } from '../../src/tui/input/terminal-input.js'
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import chalk from 'chalk'
import highlighter from 'cli-highlight'
import stripAnsi from 'strip-ansi'
import { highlightCode } from '../../src/tui/transcript/code-highlight.js'
import { renderMarkdownToAnsi } from '../../src/tui/transcript/markdown.js'
import { getTheme, setTheme } from '../../src/tui/theme.js'
import {
  buildTranscriptLines,
  failPendingToolCalls,
  maxScrollOffset,
  sliceViewport,
  summarizeToolArgs,
  buildCommittedTranscript,
  buildLiveTranscript,
  buildTranscriptLayout,
} from '../../src/tui/transcript/transcript.js'
import type { OutputBlock } from '../../src/tui/transcript/types.js'
import { buildRestoredBlocks } from '../../src/tui/transcript/restored-blocks.js'
import {
  renderStreamingMarkdown,
  splitStableMarkdown,
} from '../../src/tui/transcript/stream-markdown.js'
import {
  resolveToolResultView,
  toggleNewestToolResult,
} from '../../src/tui/transcript/expansion.js'
import {
  buildApprovalContent,
  buildMcpApprovalContent,
  renderPromptBox,
  formatRejectReasonRow,
  reduceRejectReasonKey,
  resolveApprovalKey,
} from '../../src/tui/run/approval-box.js'
import {
  formatAutoCompactionResult,
  formatManualCompactionResult,
} from '../../src/tui/commands/conversation-output.js'
import {
  formatCliSessionList,
  formatTuiSessionList,
} from '../../src/tui/commands/session-output.js'
import {
  commandCompletions,
  commandInfos,
  dispatchCommand,
} from '../../src/tui/commands/registry.js'
import type { CommandContext } from '../../src/tui/commands/contracts.js'
import type { Agent, CompactionResult } from '../../src/agent/agent.js'
import type { IndexStore } from '../../src/retrieval/types.js'
import { createEmbeddingSpace } from '../../src/retrieval/embedding-space.js'
import { RetrievalBuildError } from '../../src/retrieval/build.js'
import { OllamaModelIdentityError } from '../../src/ollama/errors.js'
import { buildTodoPanel } from '../../src/tui/transcript/todo-panel.js'
import { AgentTodoState } from '../../src/agent/state/todos.js'
import { visibleWidth } from '../../src/tui/wrap.js'
import { makeFakeAgent } from '../helpers/agent-harness.js'
import { blockText } from '../helpers/blocks.js'
import { makeSessionMeta } from '../helpers/session.js'
import { makeTempDirPool } from '../helpers/temp.js'

function plain(lines: string | string[]): string
{
  return stripAnsi(Array.isArray(lines) ? lines.join('\n') : lines)
}

const { tempDir } = makeTempDirPool()

function makeCommandContext(
  agent: Partial<Agent>,
  output: OutputBlock[] = []
): CommandContext
{
  return {
    agent: agent as Agent,
    activeModel: 'test-model',
    host: 'http://localhost:11434',
    yolo: false,
    sessionLabelId: 'abcd1234',
    pushOutput: (...blocks) => output.push(...blocks),
    pushTerminalOutput: (...blocks) => output.push(...blocks),
    clearSession()
    {},
    rebuildTranscript()
    {},
    resetTokenUsage()
    {},
    reopenModelPicker()
    {},
    switchModel: async () => ({ status: 'unchanged' }),
    setThinking: async () => ({ status: 'unchanged' }),
    getCwd: () => '/tmp/project',
    async setYolo()
    {},
    exitApp()
    {},
    resumeSession: () => false,
    saveCurrentSession: () => ({ status: 'saved', id: 'abcd1234' }),
    renameCurrentSession: () => false,
    manageQueue: async () => undefined,
    toolGrants: {
      list: () => [],
      revoke: () => false,
      revokeAll: () => ({ workspace: 0, session: 0 }),
    },
    notifyThemeChanged()
    {},
    setRawMode: () => false,
    setVimMode()
    {},
    isVimMode: () => false,
  }
}

test('command registry preserves order, aliases, help, and dispatch', async () =>
{
  const expectedOrder = [
    'help',
    'queue',
    'clear',
    'compact',
    'status',
    'mcp',
    'skills',
    'model',
    'permissions',
    'verify',
    'think',
    'theme',
    'keybindings',
    'undo',
    'redo',
    'diff',
    'copy',
    'export',
    'raw',
    'vim',
    'todo',
    'index',
    'sessions',
    'resume',
    'rename',
    'new',
    'jobs',
    'transcript',
    'telemetry',
    'exit',
  ]
  const infos = commandInfos()

  assert.deepEqual(
    infos.map((command) => command.name),
    expectedOrder
  )
  assert.deepEqual(commandCompletions(), infos)
  assert.deepEqual(
    Object.fromEntries(
      infos
        .filter((command) => command.aliases.length > 0)
        .map((command) => [command.name, command.aliases])
    ),
    {
      clear: ['reset'],
      permissions: ['perm', 'perms'],
      sessions: ['ls'],
      exit: ['quit'],
    }
  )

  const output: OutputBlock[] = []
  let clears = 0
  const context = makeCommandContext(
    {
      clearHistory()
      {
        clears++
        return 1
      },
    },
    output
  )
  assert.equal(await dispatchCommand('/help', context), true)
  const help = plain(output.map(blockText))
  let previous = -1
  for (const name of expectedOrder)
  {
    const position = help.indexOf(`/${name}`, previous + 1)
    assert.ok(position > previous, `/${name} is out of help order`)
    previous = position
  }

  assert.equal(await dispatchCommand('/RESET', context), true)
  assert.equal(clears, 1)
})

test('buildTranscriptLines renders conversation and tool results in scrollable order', () =>
{
  const blocks: OutputBlock[] = [
    { type: 'user', content: 'inspect src/agent/agent.ts' },
    { type: 'thinking', content: 'Inspect the prompt and tool flow first.' },
    { type: 'assistant', content: '## Findings\n\n- approval flow exists' },
    {
      type: 'tool_call',
      toolName: 'read_file',
      args: { path: 'src/agent/agent.ts' },
      status: 'success',
      duration: 200,
    },
    {
      type: 'tool_result',
      toolName: 'read_file',
      content: 'file contents here',
    },
  ]

  const lines = buildTranscriptLines({ blocks, streaming: '', width: 60 }).map(
    (line) => stripAnsi(line)
  )
  const viewportHeight = 5
  const liveViewport = sliceViewport(lines, viewportHeight, 0)
  const topViewport = sliceViewport(
    lines,
    viewportHeight,
    maxScrollOffset(lines.length, viewportHeight)
  )

  assert.ok(lines.some((line) => line.includes('inspect src/agent/agent.ts')))
  assert.ok(lines.some((line) => line.includes('approval flow exists')))
  assert.ok(lines.some((line) => line.includes('file contents here')))
  assert.equal(topViewport[0], lines[0])
  assert.equal(liveViewport.at(-1), lines.at(-1))
})

test('tool results collapse at render time & expand on toggle', () =>
{
  const lines = Array.from({ length: 40 }, (_, i) => `out-${i}`)
  const block: OutputBlock = {
    type: 'tool_result',
    toolName: 'bash',
    content: lines.join('\n'),
  }

  const collapsed = buildTranscriptLines({
    blocks: [block],
    streaming: '',
    width: 80,
  }).map((line) => stripAnsi(line))
  assert.ok(!collapsed.some((line) => line.includes('out-35')))
  assert.ok(collapsed.some((line) => line.includes('10 more lines')))
  assert.ok(!collapsed.some((line) => line.includes('ctrl+o expands')))

  // toggling the same block instance reveals the tail (identity-keyed state)
  toggleNewestToolResult([block])
  const expanded = buildTranscriptLines({
    blocks: [block],
    streaming: '',
    width: 80,
  }).map((line) => stripAnsi(line))
  assert.ok(expanded.some((line) => line.includes('out-39')))
  // and the cache did not bleed between expansion states
  assert.equal(expanded.length > collapsed.length, true)

  toggleNewestToolResult([block])
  const recollapsed = buildTranscriptLines({
    blocks: [block],
    streaming: '',
    width: 80,
  }).map((line) => stripAnsi(line))
  assert.deepEqual(recollapsed, collapsed)
})

test('mcp results collapse tighter than local tools', () =>
{
  const content = Array.from({ length: 30 }, (_, i) => `row-${i}`).join('\n')
  const mcpBlock: OutputBlock = {
    type: 'tool_result',
    toolName: 'mcp__fs__read',
    content,
  }
  const localBlock: OutputBlock = {
    type: 'tool_result',
    toolName: 'read_file',
    content,
  }

  const mcpView = resolveToolResultView(mcpBlock)
  const localView = resolveToolResultView(localBlock)

  assert.equal(mcpView.hiddenLines, 15)
  assert.equal(localView.hiddenLines, 0)
})

test('terminal cleanup fails pending tool calls and preserves their elapsed duration', () =>
{
  const pending: OutputBlock = {
    type: 'tool_call',
    toolName: 'read_file',
    args: { path: 'src/agent/agent.ts' },
    callId: 7,
  }
  const completed: OutputBlock = {
    type: 'tool_call',
    toolName: 'glob',
    args: { pattern: '**/*.ts' },
    callId: 8,
    status: 'success',
    duration: 25,
  }
  const olderPending: OutputBlock = {
    type: 'tool_call',
    toolName: 'grep',
    args: { pattern: 'stale' },
    callId: 99,
  }

  const blocks = failPendingToolCalls(
    [olderPending, pending, completed],
    new Map([[7, 1_000]]),
    1_450
  )

  assert.equal(blocks[0], olderPending)
  assert.deepEqual(blocks[1], {
    ...pending,
    status: 'error',
    duration: 450,
  })
  assert.equal(blocks[2], completed)
  assert.equal((pending as { status?: string }).status, undefined)
})

test('buildRestoredBlocks uses displayContent for restored user messages', () =>
{
  const blocks = buildRestoredBlocks([
    { role: 'system', content: 'System' },
    {
      role: 'user',
      content: 'clean prompt\n\n<attached file context>',
      displayContent: 'clean prompt',
    },
    { role: 'assistant', content: 'done' },
  ])

  assert.deepEqual(blocks[0], { type: 'user', content: 'clean prompt' })
  assert.equal(
    blocks.some(
      (block) =>
        block.type === 'user' && block.content.includes('attached file context')
    ),
    false
  )
})

test('buildTranscriptLines hides saved reasoning while preserving a live hint', () =>
{
  const blocks: OutputBlock[] = [
    { type: 'thinking', content: 'Read the repo before answering.' },
    { type: 'assistant', content: 'Ready.' },
  ]

  const hiddenLines = buildTranscriptLines({
    blocks,
    streaming: '',
    width: 60,
    showThinking: false,
  }).map((line) => stripAnsi(line))
  const liveHiddenLines = buildTranscriptLines({
    blocks: [],
    streaming: '',
    width: 60,
    streamingThinking: 'Inspecting files',
    showThinking: false,
  }).map((line) => stripAnsi(line))

  assert.ok(
    !hiddenLines.some((line) =>
      line.includes('Read the repo before answering.')
    )
  )
  assert.ok(hiddenLines.some((line) => line.includes('Ready.')))
  assert.ok(liveHiddenLines.some((line) => line.includes('Thinking')))
  assert.ok(liveHiddenLines.some((line) => line.includes('ctrl+t to show')))
})

test('buildTranscriptLines neutralizes untrusted terminal control sequences', () =>
{
  const blocks: OutputBlock[] = [
    { type: 'assistant', content: 'hello \x1b]52;c;AAAA\x07 world' },
    { type: 'system', content: 'system\x1b]52;c;CCCC\x07 note\x1b[2J' },
    {
      type: 'tool_result',
      toolName: 'read_file',
      content: 'before\x1b[2Jafter',
    },
    { type: 'diff', unified: '@@ -1,1 +1,1 @@\n-\x1b[2Jold\n+new' },
    {
      type: 'tool_call',
      toolName: 'hostile',
      args: {},
      display: {
        label: 'Unsafe\x1b]52;c;LABEL\x07 label',
        summary: 'bad\x1b[2Jsummary',
        mcp: false,
      },
    },
    {
      type: 'tool_call',
      toolName: 'settled_hostile',
      args: { raw: 'completed-summary-must-not-fall-back' },
      status: 'success',
      display: {
        label: 'Settled\x1b]52;c;LABEL\x07 label',
        summary: 'settled\x1b[2Jsummary',
        mcp: false,
      },
    },
  ]

  const rendered = buildTranscriptLines({
    blocks,
    streaming: 'live\x1b]52;c;BBBB\x07 text',
    width: 80,
  }).join('\n')

  assert.ok(!rendered.includes('\x1b]52'))
  assert.ok(!rendered.includes('\x1b[2J'))
  assert.ok(!plain(rendered).includes('\x07'))
  assert.ok(plain(rendered).includes('hello  world'))
  assert.ok(plain(rendered).includes('system note'))
  assert.ok(plain(rendered).includes('beforeafter'))
  // tool headers show controls escaped instead of deleting them
  assert.ok(plain(rendered).includes('Unsafe\\x1b]52;c;LABEL\\x07 label'))
  assert.ok(plain(rendered).includes('bad\\x1b[2Jsummary'))
  assert.ok(plain(rendered).includes('Settled\\x1b]52;c;LABEL\\x07 label'))
  assert.ok(plain(rendered).includes('settled\\x1b[2Jsummary'))
  assert.ok(!plain(rendered).includes('completed-summary-must-not-fall-back'))

  assert.equal(
    summarizeToolArgs({ path: 'legacy.ts' }, { label: 'Legacy', mcp: false }),
    '{"path":"legacy.ts"}'
  )
  const cyclic: Record<string, unknown> = { count: 1n }
  cyclic.self = cyclic
  assert.match(summarizeToolArgs(cyclic), /BigInt.*Circular/)
})

test('buildTranscriptLines keeps app SGR styling in system blocks but strips controls', () =>
{
  const rendered = buildTranscriptLines({
    blocks: [
      {
        type: 'system',
        content: 'plain \x1b[36mcolored\x1b[39m end\x1b[2J\x1b]52;c;DDDD\x07',
      },
    ],
    streaming: '',
    width: 80,
  }).join('\n')

  // SGR color codes from app formatters survive
  assert.ok(rendered.includes('\x1b[36m'))
  assert.ok(rendered.includes('\x1b[39m'))
  // dangerous screen/clipboard controls are removed
  assert.ok(!rendered.includes('\x1b[2J'))
  assert.ok(!rendered.includes('\x1b]52'))
  assert.ok(plain(rendered).includes('plain colored end'))
})

test('buildTranscriptLines styles settled streaming blocks & keeps the tail plain', () =>
{
  const rendered = plain(
    buildTranscriptLines({
      blocks: [],
      // '## Live' paragraph is complete (blank line follows); the fenced
      // block is still open, so it must render as raw text
      streaming: '## Live\n\n```ts\nconst value = 1',
      width: 80,
    })
  )

  assert.ok(rendered.includes('Live'))
  assert.ok(!rendered.includes('## Live'))
  assert.ok(rendered.includes('```ts'))
  assert.ok(rendered.includes('const value = 1'))
})

test('streaming markdown never styles an unclosed fence mid-block', () =>
{
  const split = splitStableMarkdown('# Done\n\ntext after\n\n```ts\nopen')
  assert.equal(split.stableText, '# Done\n\ntext after\n')
  assert.equal(split.unstableTail, '```ts\nopen')

  const tableSplit = splitStableMarkdown('intro\n\n| a | b |\n| - | - |')
  assert.equal(tableSplit.stableText, '')

  // a fence nested in a list item stays open across its blank line
  const nested = splitStableMarkdown('- item\n\n    ```js\n    x\n\n    y')
  assert.equal(nested.unstableTail, '    ```js\n    x\n\n    y')

  // a deeper-indented inner fence (markdown-in-markdown) does not close the
  // outer one, so the streamed rows match the final render
  const quoted = [
    '```markdown',
    '- item',
    '',
    '    ```js',
    '    x',
    '    ```',
    '```',
    '',
    'Para after.',
    '',
    'More text.',
  ].join('\n')
  assert.equal(splitStableMarkdown(quoted).unstableTail, 'More text.')
  assert.deepEqual(
    renderStreamingMarkdown(quoted, 80, 3).map((row) =>
      stripAnsi(row).trimEnd()
    ),
    stripAnsi(renderMarkdownToAnsi(quoted, 76))
      .split('\n')
      .map((row) => `    ${row}`.trimEnd())
  )

  // the live tail sits one blank row below the settled region, as it will
  // once it settles, so nothing shifts when the paragraph completes
  const partial = renderStreamingMarkdown('para one\n\n- a', 80, 3)
  assert.deepEqual(
    partial.map((row) => stripAnsi(row)),
    ['    para one', '    ', '    - a']
  )
})

test('renderStreamingMarkdown renders the stable region once while only the tail grows', (t) =>
{
  // an unknown language is never kept by the highlight cache, so each lookup
  // is one real render of the stable region
  const lookups = t.mock.method(highlighter, 'supportsLanguage')
  const prefix = 'stable **one**\n\n```coral-unknown\nkept row\n```\n\n'
  const frames = ['tail', 'tail grows', 'tail grows more'].map((tail) => ({
    tail,
    rows: renderStreamingMarkdown(prefix + tail, 72),
  }))
  assert.equal(lookups.mock.callCount(), 1)

  const stable = renderMarkdownToAnsi(prefix, 68)
    .split('\n')
    .map((row) => `    ${row}`)
  assert.match(plain(stable), /stable one[^]*kept row/)
  for (const { tail, rows } of frames)
    assert.deepEqual(rows, [...stable, '    ', `    ${tail}`])

  // a new boundary makes the finished tail stable, so it renders again
  const before = lookups.mock.callCount()
  renderStreamingMarkdown(`${prefix}tail grows more\n\nnext`, 72)
  assert.equal(lookups.mock.callCount(), before + 1)
})

test('streaming Markdown reuses highlighting while later references update earlier paragraphs', (t) =>
{
  setTheme(getTheme())
  const highlighted = t.mock.method(highlighter, 'highlight')
  const prefix = '[guide][manual]\n\n```ts\nconst cachedValue = 1\n```\n\n'
  renderStreamingMarkdown(prefix, 80)
  for (let index = 0; index < 5; index++)
  {
    renderStreamingMarkdown(`${prefix}paragraph ${index}\n\n`, 80)
  }
  const complete = `${prefix}[manual]: https://example.com/docs\n\n`
  const rendered = renderStreamingMarkdown(complete, 80)
  assert.deepEqual(
    rendered,
    renderMarkdownToAnsi(complete, 76)
      .split('\n')
      .map((row) => `    ${row}`)
  )
  assert.match(plain(rendered), /guide \(https:\/\/example.com\/docs\)/)
  assert.equal(highlighted.mock.callCount(), 1)
})

test('code highlighting bounds retention and invalidates presentation without caching failures', (t) =>
{
  const previousLevel = chalk.level
  t.after(() =>
  {
    chalk.level = previousLevel
    setTheme(getTheme())
  })
  const highlighted = t.mock.method(
    highlighter,
    'highlight',
    (text: string) => text
  )
  setTheme(getTheme())
  for (let index = 0; index < 256; index++)
    highlightCode(`entry ${index}`, 'ts')
  highlightCode('entry 0', 'ts')
  highlightCode('entry 256', 'ts')
  highlightCode('entry 0', 'ts')
  assert.equal(highlighted.mock.callCount(), 257)
  highlightCode('entry 1', 'ts')
  assert.equal(highlighted.mock.callCount(), 258)
  chalk.level = previousLevel === 0 ? 1 : 0
  highlightCode('entry 1', 'ts')
  setTheme(getTheme())
  highlightCode('entry 1', 'ts')
  assert.equal(highlighted.mock.callCount(), 260)

  const large = 'a'.repeat(550_000)
  highlightCode(large, 'ts')
  highlightCode('b'.repeat(550_000), 'ts')
  highlightCode(large, 'ts')
  assert.equal(highlighted.mock.callCount(), 263)
  const oversized = 'z'.repeat(2_200_000)
  highlightCode(oversized, 'ts')
  highlightCode(oversized, 'ts')
  assert.equal(highlighted.mock.callCount(), 265)

  highlighted.mock.mockImplementationOnce(() =>
  {
    throw new Error('highlight failed')
  })
  assert.equal(highlightCode('retry this code', 'ts'), 'retry this code')
  highlightCode('retry this code', 'ts')
  assert.equal(highlighted.mock.callCount(), 267)
})

test('finalized blocks retain only four recent width variants and refresh presentation', (t) =>
{
  const previousLevel = chalk.level
  t.after(() =>
  {
    chalk.level = previousLevel
    setTheme(getTheme())
  })
  let renders = 0
  const block: OutputBlock = {
    type: 'system',
    get content()
    {
      renders++
      return 'cached system output'
    },
  }
  const render = (width: number) =>
    buildTranscriptLines({ blocks: [block], streaming: '', width })
  for (const width of [80, 81, 82, 83, 80, 84, 80]) render(width)
  assert.equal(renders, 5)
  render(81)
  assert.equal(renders, 6)
  chalk.level = previousLevel === 0 ? 1 : 0
  render(81)
  setTheme(getTheme())
  render(81)
  assert.equal(renders, 8)
})

test('streaming thinking preserves ANSI rows and only wraps newly completed lines and the tail', (t) =>
{
  const previousLevel = chalk.level
  t.after(() =>
  {
    chalk.level = previousLevel
    setTheme(getTheme())
  })
  chalk.level = 1
  const prefix = `completed-work-marker ${'wide 界 🙂 words '.repeat(30)}\n\n`
  const inputs = [
    prefix + 'tail',
    prefix + 'tail grows',
    prefix + 'tail grows\n\tnew line',
    prefix + 'tail grows\n\tnew line\x1b]52;c;payload',
    prefix + 'tail grows\n\tnew line\x1b]52;c;payload\x07safe',
    'replacement\nshort',
    '',
    'after reset\nnext',
  ]
  const reference = (content: string, width: number) =>
    buildTranscriptLines({
      blocks: content ? [{ type: 'thinking', content }] : [],
      streaming: '',
      width,
    })
  const expected = inputs.map((content) => reference(content, 40))
  // pin the string/RegExp overload so the passthrough call typechecks
  const split: (
    this: string,
    separator: string | RegExp,
    limit?: number
  ) => string[] = String.prototype.split
  let completedWraps = 0
  t.mock.method(
    String.prototype,
    'split',
    function (this: string, separator: string | RegExp, limit?: number)
    {
      if (String(this).includes('completed-work-marker')) completedWraps++
      return split.call(String(this), separator, limit)
    }
  )
  let initialWraps = 0
  for (let index = 0; index < inputs.length; index++)
  {
    const actual = buildTranscriptLines({
      blocks: [],
      streaming: '',
      streamingThinking: inputs[index]!,
      width: 40,
    })
    assert.deepEqual(actual, expected[index])
    if (index === 0) initialWraps = completedWraps
    if (index > 0 && index < 5) assert.equal(completedWraps, initialWraps)
  }
  assert.ok(initialWraps > 0)
  for (const width of [18, 80])
  {
    const expectedResize = reference(prefix, width)
    buildTranscriptLines({
      blocks: [],
      streaming: '',
      streamingThinking: prefix,
      width: 40,
    })
    const beforeResize = completedWraps
    assert.deepEqual(
      buildTranscriptLines({
        blocks: [],
        streaming: '',
        streamingThinking: prefix,
        width,
      }),
      expectedResize
    )
    assert.ok(completedWraps > beforeResize)
  }
  chalk.level = 0
  const uncolored = reference(prefix, 40)
  chalk.level = 1
  buildTranscriptLines({
    blocks: [],
    streaming: '',
    streamingThinking: prefix,
    width: 40,
  })
  chalk.level = 0
  assert.deepEqual(
    buildTranscriptLines({
      blocks: [],
      streaming: '',
      streamingThinking: prefix,
      width: 40,
    }),
    uncolored
  )
  const beforeThemeChange = completedWraps
  setTheme(getTheme())
  buildTranscriptLines({
    blocks: [],
    streaming: '',
    streamingThinking: prefix,
    width: 40,
  })
  assert.ok(completedWraps > beforeThemeChange)

  const oversized = `completed-work-marker ${'v'.repeat(1_050_000)}\n`
  buildTranscriptLines({
    blocks: [],
    streaming: '',
    streamingThinking: oversized,
    width: 80,
  })
  // size alone never drops the cache
  const firstOversized = completedWraps
  buildTranscriptLines({
    blocks: [],
    streaming: '',
    streamingThinking: oversized,
    width: 80,
  })
  assert.equal(completedWraps, firstOversized)
})

test('session list formatters sanitize session identifiers and models', () =>
{
  const sessions = [
    makeSessionMeta({
      id: 'abcd1234\x1b[2J',
      model: 'test-model\x1b]52;c;AAAA\x07',
      title: 'Unsafe\x1b[2J title',
    }),
  ]
  const cli = formatCliSessionList(sessions)
  const tui = formatTuiSessionList(sessions, null)

  assert.ok(!cli.includes('\x1b[2J'))
  assert.ok(!cli.includes('\x1b]52'))
  assert.ok(!tui.includes('\x1b[2J'))
  assert.ok(!tui.includes('\x1b]52'))
  assert.ok(plain(cli).includes('abcd1234  test-model'))
  assert.ok(plain(tui).includes('abcd1234  test-model'))
})

test('compaction formatters clear undo history only for summarized results', () =>
{
  const compacted: CompactionResult = {
    type: 'summarized',
    beforeMessages: 8,
    afterMessages: 4,
    beforeTokens: 900,
    afterTokens: 300,
  }
  const pruned: CompactionResult = {
    type: 'pruned',
    beforeMessages: 8,
    afterMessages: 8,
    beforeTokens: 1200,
    afterTokens: 800,
    removedToolResults: 2,
    removedReasoning: 3,
  }

  assert.ok(
    plain(formatManualCompactionResult(compacted)).includes(
      'Undo history cleared'
    )
  )
  assert.ok(
    !plain(formatAutoCompactionResult(pruned)).includes('Undo history cleared')
  )
  assert.ok(
    plain(formatAutoCompactionResult(pruned)).includes(
      '2 old tool results and 3 old reasoning fields'
    )
  )
  assert.ok(
    plain(formatAutoCompactionResult(compacted)).includes(
      'Undo history cleared'
    )
  )
})

test('approval and confirm boxes share framed prompt rendering', () =>
{
  const render = (content: ReturnType<typeof buildApprovalContent>) =>
    plain(renderPromptBox(content, 50, 200, 0).lines)

  const longCommand = `${'x'.repeat(100)} important-tail`
  const longApproval = render(
    buildApprovalContent(
      'bash',
      { command: longCommand },
      50,
      undefined,
      undefined,
      { label: 'Shell', summary: longCommand, mcp: false }
    )
  )
  assert.ok(longApproval.includes('important-tail'))

  const hostileTitle = render(
    buildApprovalContent('unsafe\x1b[2J\nname', {}, 50, undefined, undefined, {
      label: 'Friendly',
      summary: '',
      mcp: false,
    })
  )
  assert.ok(!hostileTitle.includes('\x1b[2J'))
  assert.ok(hostileTitle.includes('Allow unsafe\\x1b[2J name?'))

  // full MCP launch identity must stay inspectable before trust persists
  const mcpContent = buildMcpApprovalContent({
    alias: 'fixture',
    command: 'node',
    executable: '/usr/local/bin/node',
    args: ['server.js', '--flag'],
    launchCwd: '/home/user',
    passEnv: ['API_TOKEN_NAME'],
    enabledTools: ['echo'],
    yoloTools: ['echo'],
    fingerprint: 'f'.repeat(64),
  })
  const mcp = plain(renderPromptBox(mcpContent, 80, 200, 0).lines)
  assert.ok(mcp.includes('Resolved executable: /usr/local/bin/node'))
  assert.ok(mcp.includes('Arguments: ["server.js","--flag"]'))
  assert.ok(mcp.includes('Forwarded environment names: API_TOKEN_NAME'))
  assert.ok(mcp.includes('Yolo-eligible tools: echo'))
  // the fingerprint hard-wraps across rows; compare w/o frame & whitespace
  assert.ok(mcp.replace(/[\s│]/g, '').includes(`Fingerprint:${'f'.repeat(64)}`))

  // a bounded viewport pins title & actions while the body scrolls; the MCP
  // raw-JSON format follows the presentation snapshot, not name sniffing
  const long = buildApprovalContent(
    'mcp__fixture__echo',
    { text: 'x'.repeat(4_000) },
    50,
    undefined,
    undefined,
    { label: 'MCP · fixture · echo', mcp: true }
  )
  const bounded = renderPromptBox(long, 50, 16, 0)
  assert.ok(bounded.lines.length <= 16)
  assert.ok(bounded.maxOffset > 0)
  const boundedText = plain(bounded.lines)
  assert.ok(boundedText.includes('Allow mcp__fixture__echo?'))
  assert.match(boundedText, /lines 1-\d+ of \d+/)
  const scrolled = plain(renderPromptBox(long, 50, 16, bounded.maxOffset).lines)
  assert.match(scrolled, new RegExp(`of \\d+`))
  assert.notEqual(boundedText, scrolled)

  // legal narrow geometry stays inside both hard viewport dimensions
  const narrow = buildMcpApprovalContent({
    alias: 'a'.repeat(32),
    command: 'node',
    executable: '/usr/local/bin/node',
    args: ['x'.repeat(4_096)],
    launchCwd: '/home/user',
    passEnv: [],
    enabledTools: ['t'.repeat(128)],
    yoloTools: [],
    fingerprint: 'f'.repeat(64),
  })
  const narrowTop = renderPromptBox(narrow, 20, 10, 0)
  assert.ok(narrowTop.lines.length <= 10)
  assert.ok(narrowTop.lines.every((line) => visibleWidth(line) <= 20))
  assert.ok(narrowTop.maxOffset > 0)
  const fingerprintReachable = Array.from(
    { length: narrowTop.maxOffset + 1 },
    (_, offset) => plain(renderPromptBox(narrow, 20, 10, offset).lines)
  ).some((rendered) => rendered.includes('f'.repeat(8)))
  assert.equal(fingerprintReachable, true)

  // tool approvals offer a session-scoped allow-always action; MCP launch
  // trust keeps its y/n-only actions because grants never cover launches
  const keys = ({ choices }: ReturnType<typeof buildApprovalContent>) =>
    choices.map(({ key, label }) => `${key} ${label}`)
  assert.deepEqual(keys(buildApprovalContent('bash', {}, 60)), [
    'y approve',
    'a allow always (session)',
    'n reject',
  ])
  const mcpTrust = buildMcpApprovalContent({
    alias: 'fixture',
    command: 'node',
    executable: '/usr/bin/node',
    args: [],
    launchCwd: '/tmp',
    passEnv: [],
    enabledTools: ['echo'],
    yoloTools: [],
    fingerprint: 'f'.repeat(64),
  })
  assert.deepEqual(keys(mcpTrust), ['y trust & launch', 'n reject'])
})

test('todo panel and commands follow the active Agent session lifecycle', async () =>
{
  const initialTodos = [
    { content: 'inspect state', status: 'in_progress' as const },
    { content: 'finish handoff', status: 'pending' as const },
  ]
  const state = new AgentTodoState(initialTodos)
  const output: OutputBlock[] = []
  let historyClears = 0
  const agent: Partial<Agent> = {
    getTodos: () => state.snapshot(),
    clearTodos: () => state.clear(),
    clearHistory: () =>
    {
      historyClears += 1
      return 2
    },
  }
  const context = makeCommandContext(agent, output)
  const savedSnapshots: ReturnType<typeof state.snapshot>[] = []
  context.saveCurrentSession = () =>
  {
    savedSnapshots.push(state.snapshot())
    return { status: 'saved', id: 'abcd1234' }
  }
  context.clearSession = () => state.clear()

  assert.match(plain(buildTodoPanel(state.snapshot(), 48)), /inspect state/)
  assert.equal(await dispatchCommand('/todo', context), true)
  const viewed = output.at(-1)
  assert.equal(viewed?.type, 'system')
  if (viewed?.type === 'system')
  {
    assert.match(plain(viewed.content), /inspect state/)
    assert.match(plain(viewed.content), /finish handoff/)
  }

  assert.equal(await dispatchCommand('/todo clear', context), true)
  assert.deepEqual(state.snapshot(), [])
  assert.deepEqual(savedSnapshots, [[]])

  state.replace(initialTodos)
  assert.equal(await dispatchCommand('/clear', context), true)
  assert.deepEqual(state.snapshot(), [])
  assert.equal(historyClears, 1)
  assert.equal(savedSnapshots.length, 1)

  state.replace(initialTodos)
  assert.equal(await dispatchCommand('/new', context), true)
  assert.deepEqual(savedSnapshots.at(-1), initialTodos)
  assert.deepEqual(state.snapshot(), [])
  assert.equal(historyClears, 2)
})

test('/new preserves the current conversation when session saving fails', async () =>
{
  const output: OutputBlock[] = []
  let historyClears = 0
  let sessionClears = 0
  const context = makeCommandContext(
    {
      clearHistory: () =>
      {
        historyClears += 1
        return 3
      },
    },
    output
  )
  context.saveCurrentSession = () => ({ status: 'error' })
  context.clearSession = () =>
  {
    sessionClears += 1
  }

  assert.equal(await dispatchCommand('/new', context), true)
  assert.equal(historyClears, 0)
  assert.equal(sessionClears, 0)
  assert.match(plain(output.map(blockText)), /could not be saved.*not started/)
})

test('dispatchCommand persists after successful manual compaction', async () =>
{
  const compacted: CompactionResult = {
    type: 'summarized',
    beforeMessages: 8,
    afterMessages: 4,
    beforeTokens: 900,
    afterTokens: 300,
  }
  const output: OutputBlock[] = []
  let saves = 0
  let rebuilds = 0

  const ctx = makeCommandContext(
    {
      getMessageCount: () => 8,
      forceCompact: async () => compacted,
    },
    output
  )
  ctx.saveCurrentSession = () =>
  {
    saves += 1
    return { status: 'saved', id: 'abcd1234' }
  }
  ctx.rebuildTranscript = () =>
  {
    rebuilds += 1
  }

  assert.equal(await dispatchCommand('/compact', ctx), true)
  assert.equal(saves, 1)
  assert.equal(rebuilds, 1)
  assert.ok(
    plain(
      output
        .filter(
          (block): block is Extract<OutputBlock, { type: 'system' }> =>
            block.type === 'system'
        )
        .map(blockText)
    ).includes('Undo history cleared')
  )
})

test('dispatchCommand does not save interrupted manual compaction', async () =>
{
  const dir = await tempDir('coral-tui-compact-abort-')
  const controller = new AbortController()
  const { agent } = makeFakeAgent(dir, [], {
    inferenceClient: {
      async *chatStream(_request, signal)
      {
        assert.equal(signal, controller.signal)
        controller.abort()
        yield {
          message: { role: 'assistant', content: 'partial' },
          done: false,
        }
      },
    },
  })
  agent.restoreMessages([
    { role: 'system', content: 'System' },
    { role: 'user', content: 'one' },
    { role: 'assistant', content: 'two' },
    { role: 'user', content: 'three' },
    { role: 'assistant', content: 'four' },
  ])
  const beforeMessages = agent.getMessages().map((message) => message.content)
  const output: OutputBlock[] = []
  let saves = 0
  const ctx = makeCommandContext(agent, output)
  ctx.signal = controller.signal
  ctx.saveCurrentSession = () =>
  {
    saves += 1
    return { status: 'saved', id: 'abcd1234' }
  }

  assert.equal(await dispatchCommand('/compact', ctx), true)
  assert.equal(saves, 0)
  assert.equal(agent.getCompactionCount(), 0)
  assert.deepEqual(
    agent.getMessages().map((message) => message.content),
    beforeMessages
  )
  const rendered = plain(
    output
      .filter(
        (block): block is Extract<OutputBlock, { type: 'system' }> =>
          block.type === 'system'
      )
      .map(blockText)
  )
  assert.ok(rendered.includes('Compaction interrupted'))
  assert.ok(!rendered.includes('Context compacted'))
})

test('dispatchCommand handles undo and redo transcript rebuilds', async () =>
{
  const output: OutputBlock[] = []
  let rebuilds = 0
  let gaugeResets = 0
  let saves = 0
  const ctx = makeCommandContext(
    {
      undoLastTurn: async () => ({
        ok: true,
        message: 'Undid last turn',
        removedMessages: 3,
        changedFiles: 1,
      }),
      redoLastTurn: async () => ({
        ok: true,
        message: 'Redid last turn',
        restoredMessages: 3,
        changedFiles: 1,
      }),
    } as Partial<Agent>,
    output
  )
  ctx.rebuildTranscript = () =>
  {
    rebuilds += 1
  }
  ctx.resetTokenUsage = () =>
  {
    gaugeResets += 1
  }
  ctx.saveCurrentSession = () =>
  {
    saves += 1
    return { status: 'saved', id: 'abcd1234' }
  }

  assert.equal(await dispatchCommand('/undo', ctx), true)
  assert.equal(await dispatchCommand('/redo', ctx), true)

  assert.equal(rebuilds, 2)
  assert.equal(gaugeResets, 0)
  assert.equal(saves, 2)
  const rendered = plain(
    output
      .filter(
        (block): block is Extract<OutputBlock, { type: 'system' }> =>
          block.type === 'system'
      )
      .map(blockText)
  )
  assert.ok(
    rendered.includes('Undid last turn (3 messages removed, 1 file updated)')
  )
  assert.ok(
    rendered.includes('Redid last turn (3 messages restored, 1 file updated)')
  )
})

test('an undo committed during cancellation still reconciles and persists', async () =>
{
  let releaseUndo = () =>
  {}
  const undoGate = new Promise<void>((resolve) =>
  {
    releaseUndo = resolve
  })
  const controller = new AbortController()
  const output: OutputBlock[] = []
  let rebuilds = 0
  let saves = 0
  const context = makeCommandContext(
    {
      async undoLastTurn()
      {
        await undoGate
        return { ok: true, message: 'Undid last turn', changedFiles: 1 }
      },
    },
    output
  )
  context.signal = controller.signal
  context.pushOutput = (...blocks) =>
  {
    if (!controller.signal.aborted) output.push(...blocks)
  }
  context.rebuildTranscript = () =>
  {
    rebuilds += 1
  }
  context.saveCurrentSession = () =>
  {
    saves += 1
    return { status: 'saved', id: 'abcd1234' }
  }

  const undo = dispatchCommand('/undo', context)
  await Promise.resolve()
  controller.abort()
  releaseUndo()
  assert.equal(await undo, true)
  assert.equal(rebuilds, 1)
  assert.equal(saves, 1)
  assert.match(plain(output.map(blockText)), /Undid last turn/)
})

test('dispatchCommand reports empty undo stack without saving', async () =>
{
  const output: OutputBlock[] = []
  let saves = 0
  const ctx = makeCommandContext(
    {
      undoLastTurn: async () => ({ ok: false, message: 'Nothing to undo' }),
    } as Partial<Agent>,
    output
  )
  ctx.saveCurrentSession = () =>
  {
    saves += 1
    return { status: 'saved', id: 'abcd1234' }
  }

  assert.equal(await dispatchCommand('/undo', ctx), true)
  assert.equal(saves, 0)
  assert.ok(plain(output.map(blockText)).includes('Nothing to undo'))
})

test('dispatchCommand passes the command abort signal into /index', async () =>
{
  const output: OutputBlock[] = []
  const controller = new AbortController()
  let seenSignal: AbortSignal | undefined
  let closed = false
  const embeddingSpace = createEmbeddingSpace('http://ollama.test', {
    model: 'test-embed:latest',
    digest: 'a'.repeat(64),
  })
  const store: IndexStore = {
    space: embeddingSpace,
    ensureProject: () => 1,
    listFiles: () => new Map(),
    touchFile: () => true,
    upsertFile: () => true,
    deleteFile: () => true,
    deleteMissingFiles: () => true,
    search: () => [],
    close()
    {
      closed = true
    },
  }
  const ctx = makeCommandContext({} as Agent, output)
  ctx.signal = controller.signal
  ctx.buildIndexer = (cwd, host, signal) =>
  {
    assert.equal(cwd, '/tmp/project')
    assert.equal(host, 'http://localhost:11434')
    seenSignal = signal
    return {
      store,
      embeddingModel: 'test-embed',
      indexer: {
        ensureIndexed: async () => ({
          totalFiles: 1,
          embeddedFiles: 1,
          chunks: 1,
          skippedFiles: [],
        }),
      } as never,
    }
  }

  assert.equal(await dispatchCommand('/index', ctx), true)
  assert.equal(seenSignal, controller.signal)
  assert.equal(closed, true)
  assert.ok(plain(output.map(blockText)).includes('Indexed 1/1'))
})

test('/model honors command cancellation and reports only committed switches', async () =>
{
  const originalFetch = globalThis.fetch
  const seenSignals: Array<AbortSignal | null | undefined> = []
  globalThis.fetch = async (_input, init) =>
  {
    seenSignals.push(init?.signal)
    return new Response(
      JSON.stringify({
        models: [
          {
            name: 'next-model',
            model: 'next-model',
            size: 0,
            modified_at: '',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }

  try
  {
    const dir = await tempDir('coral-tui-model-command-')
    const { agent } = makeFakeAgent(dir, [])

    const abortedOutput: OutputBlock[] = []
    const aborted = new AbortController()
    aborted.abort()
    let abortedSwitches = 0
    const abortedContext = makeCommandContext(agent, abortedOutput)
    abortedContext.signal = aborted.signal
    abortedContext.switchModel = async () =>
    {
      abortedSwitches++
      return { status: 'changed' }
    }

    assert.equal(
      await dispatchCommand('/model next-model', abortedContext),
      true
    )
    assert.equal(seenSignals.at(-1)?.aborted, true)
    assert.equal(abortedSwitches, 0)
    assert.ok(!plain(abortedOutput.map(blockText)).includes('Switched model'))
    assert.match(
      plain(abortedOutput.map(blockText)),
      /Model switch interrupted/
    )

    const committedOutput: OutputBlock[] = []
    let saves = 0
    const committedContext = makeCommandContext(agent, committedOutput)
    committedContext.activeModel = 'old-model'
    committedContext.switchModel = async () => ({ status: 'changed' })
    committedContext.saveCurrentSession = () =>
    {
      saves++
      return { status: 'saved', id: 'abcd1234' }
    }

    assert.equal(
      await dispatchCommand('/model next-model', committedContext),
      true
    )
    assert.equal(saves, 0)
    assert.ok(
      plain(committedOutput.map(blockText)).includes(
        'Switched model: old-model'
      )
    )
  }
  finally
  {
    globalThis.fetch = originalFetch
  }
})

test('/index preserves a configured model across async missing-model failure', async () =>
{
  const output: OutputBlock[] = []
  const ctx = makeCommandContext({} as Agent, output)
  ctx.buildIndexer = async () =>
  {
    throw new RetrievalBuildError(
      'custom-embed',
      new OllamaModelIdentityError(
        'missing',
        'Embedding model "custom-embed" is not listed by Ollama'
      )
    )
  }

  assert.equal(await dispatchCommand('/index', ctx), true)
  const rendered = plain(output.map(blockText))
  assert.match(rendered, /embedding model custom-embed/)
  assert.match(rendered, /ollama pull custom-embed/)
  assert.doesNotMatch(rendered, /ollama pull nomic-embed-text/)
})

test('/index does not suggest pulling for artifact identity drift', async () =>
{
  const output: OutputBlock[] = []
  const ctx = makeCommandContext({} as Agent, output)
  ctx.buildIndexer = async () =>
  {
    throw new Error(
      'Embedding model custom-embed changed artifact identity during retrieval'
    )
  }

  assert.equal(await dispatchCommand('/index', ctx), true)
  const rendered = plain(output.map(blockText))
  assert.match(rendered, /changed artifact identity/)
  assert.doesNotMatch(rendered, /ollama pull/)
})

test('approval shortcuts cannot grant permission and complete diffs remain inspectable', () =>
{
  for (const kind of ['tool', 'mcp', 'doom'] as const)
  {
    for (const raw of ['\x19', '\x1by', '\x0e'])
    {
      const event = toInputEvent(raw)!
      const action = resolveApprovalKey(kind, event.input, event.key)
      assert.ok(action === undefined || action === 'locked')
    }
    for (const [raw, expected] of [
      ['y', 'approve'],
      ['\x03', 'abort'],
    ] as const)
    {
      const event = toInputEvent(raw)!
      assert.equal(resolveApprovalKey(kind, event.input, event.key), expected)
    }
    const escape = toInputEvent('\x1b')!
    assert.equal(
      resolveApprovalKey(kind, escape.input, escape.key),
      kind === 'mcp' ? 'abort' : 'reject'
    )
  }
  // n opens the reason row on tool prompts and stays an instant reject elsewhere
  const reject = toInputEvent('N')!
  assert.equal(resolveApprovalKey('tool', reject.input, reject.key), 'reason')
  assert.equal(resolveApprovalKey('mcp', reject.input, reject.key), 'reject')
  assert.equal(resolveApprovalKey('doom', reject.input, reject.key), 'reject')
  const noKey = {
    return: false,
    escape: false,
    backspace: false,
    delete: false,
    ctrl: false,
    meta: false,
    tab: false,
  }
  assert.deepEqual(reduceRejectReasonKey('', 'use rg', noKey), {
    kind: 'edit',
    draft: 'use rg',
  })
  assert.deepEqual(reduceRejectReasonKey('a', '\x1b[31m b', noKey), {
    kind: 'edit',
    draft: 'a b',
  })
  assert.deepEqual(
    reduceRejectReasonKey('ok 👨‍👩‍👧', '', { ...noKey, backspace: true }),
    { kind: 'edit', draft: 'ok ' }
  )
  assert.deepEqual(
    reduceRejectReasonKey('', '', { ...noKey, backspace: true }),
    { kind: 'exit' }
  )
  assert.deepEqual(reduceRejectReasonKey('x', '', { ...noKey, return: true }), {
    kind: 'submit',
  })
  assert.deepEqual(reduceRejectReasonKey('x', '', { ...noKey, escape: true }), {
    kind: 'reject',
  })
  assert.deepEqual(reduceRejectReasonKey('x', 'y', { ...noKey, ctrl: true }), {
    kind: 'ignore',
  })
  assert.equal(
    reduceRejectReasonKey('', 'z'.repeat(600), noKey).kind === 'edit' &&
      (reduceRejectReasonKey('', 'z'.repeat(600), noKey) as { draft: string })
        .draft.length,
    500
  )
  const always = toInputEvent('a')!
  assert.equal(resolveApprovalKey('tool', always.input, always.key), 'always')
  assert.equal(resolveApprovalKey('mcp', always.input, always.key), undefined)
  const persist = toInputEvent('p')!
  assert.equal(
    resolveApprovalKey('tool', persist.input, persist.key),
    'persist'
  )
  assert.equal(resolveApprovalKey('mcp', persist.input, persist.key), undefined)
  assert.equal(
    resolveApprovalKey('doom', persist.input, persist.key),
    undefined
  )
  const sessionOnly = buildApprovalContent('bash', { command: 'ls' }, 80)
  assert.deepEqual(
    sessionOnly.choices.map(({ key }) => key),
    ['y', 'a', 'n']
  )
  const reasonRows = stripAnsi(
    renderPromptBox(
      sessionOnly,
      80,
      15,
      0,
      formatRejectReasonRow('use rg', 76)
    ).lines.join('\n')
  )
  assert.match(reasonRows, /reason › use rg▌/)
  assert.doesNotMatch(reasonRows, /approve/)
  assert.match(stripAnsi(formatRejectReasonRow('', 76)), /why\? enter rejects/)
  const persistable = buildApprovalContent(
    'bash',
    { command: 'ls' },
    80,
    undefined,
    undefined,
    undefined,
    { persistable: true }
  )
  assert.deepEqual(
    persistable.choices.map(({ key }) => key),
    ['y', 'a', 'p', 'n']
  )
  const diff =
    '--- a/file\n+++ b/file\n@@ -1 +1,50 @@\n-old\n' +
    Array.from({ length: 50 }, (_, i) => `+line ${i}`).join('\n')
  const content = buildApprovalContent('edit_file', { path: 'file' }, 80, diff)
  assert.match(stripAnsi(content.bodyLines.join('\n')), /line 49/)
  const bottom = renderPromptBox(content, 80, 15, 10000)
  assert.match(stripAnsi(bottom.lines.join('\n')), /line 49/)
})

test('the committed transcript is cached on the blocks array and the layout equals committed plus live', () =>
{
  const blocks: OutputBlock[] = [
    { type: 'user', content: 'first' },
    {
      type: 'tool_result',
      toolName: 'bash',
      content: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'),
      isError: false,
    },
    { type: 'tool_call', toolName: 'bash', args: {}, callId: 2 },
    { type: 'assistant', content: 'after the pending call' },
  ]
  const base = { blocks, streaming: 'streaming tail', width: 60 }

  const committedA = buildCommittedTranscript({ ...base, spinnerTick: 1 })
  const committedB = buildCommittedTranscript({ ...base, spinnerTick: 7 })
  // the boundary sits at the pending tool call, and ticks reuse the same rows
  assert.equal(committedA.blockCount, 2)
  assert.equal(committedA.lines, committedB.lines)
  assert.match(committedA.lines.join('\n'), /more lines/)

  const expanded = buildCommittedTranscript({ ...base, forceExpanded: true })
  assert.doesNotMatch(expanded.lines.join('\n'), /more lines/)
  assert.match(expanded.lines.join('\n'), /line 39/)

  const live = buildLiveTranscript({ ...base, spinnerTick: 1 }, 2)
  assert.match(live.lines.join('\n'), /after the pending call/)
  assert.match(live.lines.join('\n'), /streaming tail/)

  const layout = buildTranscriptLayout({ ...base, spinnerTick: 1 })
  assert.deepEqual(layout.lines, [...committedA.lines, ...live.lines])
  assert.equal(layout.results.length, 1)
  assert.equal(layout.results[0]!.start, committedA.results[0]!.start)
})

test('/think recovers from an unsupported launch level without inference', async (t) =>
{
  const { agent, streams } = makeFakeAgent(await tempDir(), [], {
    think: 'xhigh',
    inferenceClient: {
      showModel: async () => ({
        contextLength: 8192,
        architecture: 'gemma',
        thinkingValues: ['false', 'high'],
      }),
    },
  })
  t.after(() => agent.dispose())
  const output: OutputBlock[] = []
  const context = makeCommandContext(agent, output)
  context.setThinking = async (thinking) =>
  {
    await agent.configureModel(
      agent.getModel(),
      { thinking },
      new AbortController().signal
    )
    return { status: 'changed' }
  }
  await assert.rejects(agent.fetchContextWindow(), /Unsupported thinking/)
  await dispatchCommand('/think', context)
  assert.match(JSON.stringify(output), /auto, off, high/)
  await dispatchCommand('/think high', context)
  assert.equal(agent.getModelControls().thinking, 'high')
  await dispatchCommand('/think auto', context)
  assert.equal(agent.getModelControls().thinking, undefined)
  assert.equal(streams(), 0)
})
