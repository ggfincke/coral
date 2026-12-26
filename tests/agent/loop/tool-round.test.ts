// tests/agent/loop/tool-round.test.ts
// causal tests for tool-round settlement, effects, and abort cardinality

import {
  normalizeApprovalDecision,
  rejectionError,
} from '../../../src/agent/loop/tool-round.js'
import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { CodeIntelService } from '../../../src/lsp/contracts.js'
import { ToolCatalog } from '../../../src/tools/catalog.js'
import type { SubagentRunner } from '../../../src/tools/subagent.js'
import type {
  Tool,
  ToolCallPresentation,
  ToolExecutionContext,
} from '../../../src/tools/tool.js'
import { writeTool } from '../../../src/tools/write.js'
import { AgentTodoState } from '../../../src/agent/state/todos.js'
import { DoomLoopDetector } from '../../../src/agent/loop/doom-loop.js'
import {
  ToolRoundExecutor,
  type PreparedToolRound,
  type ToolResultRoundAllowance,
} from '../../../src/agent/loop/tool-round.js'
import { estimateModelRequestMessageTokens } from '../../../src/agent/request/projection.js'
import type { ToolPermissions } from '../../../src/config/permissions.js'
import { MALFORMED_TOOL_ARGUMENTS_KEY } from '../../../src/types/inference.js'
import { withDeadline } from '../../helpers/deadline.js'
import { makeTempDirPool } from '../../helpers/temp.js'

const { tempDir } = makeTempDirPool()

const codeIntel: CodeIntelService = {
  async query()
  {
    return 'unused'
  },
  async dispose()
  {},
}

const subagentRunner: SubagentRunner = async () => ({ text: 'unused' })

function createExecutor(
  cwd: string,
  permissions: ToolPermissions,
  todoState = new AgentTodoState()
): ToolRoundExecutor
{
  return new ToolRoundExecutor({
    cwd,
    ollamaHost: 'http://ollama.test',
    permissions,
    subagentRunner,
    codeIntel,
    todoState,
  })
}

function allowanceFor(
  round: PreparedToolRound,
  extraTokens = 100_000
): ToolResultRoundAllowance
{
  const minimumTokens = round.minimumResultMessages.map(
    estimateModelRequestMessageTokens
  )
  return {
    minimumTokens,
    remainingTokens:
      minimumTokens.reduce((total, tokens) => total + tokens, 0) + extraTokens,
  }
}

test('ToolRoundExecutor isolates prepared calls and rejects an undersized allowance', async () =>
{
  const cwd = await tempDir('coral-tool-round-reservation-')
  let executions = 0
  let callbacks = 0
  const tool: Tool = {
    name: 'search_code',
    description: 'reservation fixture',
    parameters: { type: 'object', properties: {} },
    parallelSafe: true,
    async execute()
    {
      executions++
      return { output: 'unexpected' }
    },
  }
  const catalog = new ToolCatalog({ trustedTools: [tool] })
  const executor = createExecutor(cwd, { search_code: 'always_allow' })
  const source = [
    {
      type: 'function' as const,
      function: {
        name: 'Search-Code',
        arguments: {
          nested: { value: 'original' },
          values: ['original'],
        },
      },
    },
  ]
  const round = executor.prepare(source, catalog)

  assert.equal(source[0]!.function.name, 'Search-Code')
  assert.equal(round.calls[0]!.function.name, 'search_code')
  assert.notEqual(round.calls[0], source[0])
  assert.notEqual(round.storedCalls[0], round.calls[0])
  assert.equal(Object.isFrozen(round.calls), true)
  assert.equal(Object.isFrozen(round.calls[0]), true)
  assert.equal(Object.isFrozen(round.calls[0]!.function), true)
  assert.equal(Object.isFrozen(round.calls[0]!.function.arguments), true)
  assert.equal(Object.isFrozen(round.calls[0]!.function.arguments.nested), true)
  assert.equal(Object.isFrozen(round.storedCalls), true)
  assert.equal(Object.isFrozen(round.storedCalls[0]), true)
  assert.equal(Object.isFrozen(round.minimumResultMessages), true)
  assert.equal(Object.isFrozen(round.minimumResultMessages[0]), true)

  source[0]!.function.name = 'mutated'
  const sourceNested = source[0]!.function.arguments.nested as { value: string }
  const sourceValues = source[0]!.function.arguments.values as string[]
  sourceNested.value = 'mutated'
  sourceValues.push('mutated')
  assert.equal(round.calls[0]!.function.name, 'search_code')
  assert.deepEqual(round.calls[0]!.function.arguments, {
    nested: { value: 'original' },
    values: ['original'],
  })

  const mismatched = await executor.execute({
    model: 'test-model',
    round,
    allowance: {
      minimumTokens: [0],
      remainingTokens: 0,
    },
    doomLoop: new DoomLoopDetector(),
    events: {
      onToolCall()
      {
        callbacks++
      },
      onToolApproval()
      {
        callbacks++
        return Promise.resolve(true)
      },
      onToolResult()
      {
        callbacks++
      },
    },
  })

  assert.equal(mismatched.status, 'failed')
  if (mismatched.status !== 'failed') return
  assert.match(mismatched.error.message, /does not match the prepared minimum/i)
  assert.equal(Object.isFrozen(mismatched.outcome), true)

  const underfundedRound = executor.prepare(round.calls, catalog)
  const allowance = allowanceFor(underfundedRound, 0)
  const execution = await executor.execute({
    model: 'test-model',
    round: underfundedRound,
    allowance: {
      minimumTokens: allowance.minimumTokens,
      remainingTokens: allowance.remainingTokens - 1,
    },
    doomLoop: new DoomLoopDetector(),
    events: {
      onToolCall()
      {
        callbacks++
      },
      onToolApproval()
      {
        callbacks++
        return Promise.resolve(true)
      },
      onToolResult()
      {
        callbacks++
      },
    },
  })

  assert.equal(execution.status, 'failed')
  if (execution.status !== 'failed') return
  assert.match(execution.error.message, /cannot fit every reserved minimum/i)
  assert.equal(executions, 0)
  assert.equal(callbacks, 0)
  assert.deepEqual(execution.outcome.toolResults, [])
})

test('ToolRoundExecutor preserves catalog, batching, effects, and callback-failure progress', async () =>
{
  const cwd = await tempDir('coral-tool-round-')
  const todoState = new AgentTodoState([
    { content: 'before', status: 'pending' },
  ])
  let active = 0
  let maxActive = 0
  let searchExecutions = 0
  let seenContext: ToolExecutionContext | undefined

  const searchTool: Tool = {
    name: 'search_code',
    description: 'parallel effect fixture',
    parameters: { type: 'object', properties: {} },
    parallelSafe: true,
    display: { label: 'Search' },
    async execute(_args, context)
    {
      const execution = ++searchExecutions
      seenContext = context
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 20))
      active--

      if (execution === 1)
      {
        return {
          output: 'first result',
          diff: 'first diff',
          change: { path: 'first.ts', before: 'old', after: 'new' },
        }
      }
      return {
        output: 'second result',
        todoChange: {
          before: [{ content: 'before', status: 'pending' }],
          after: [{ content: 'after', status: 'completed' }],
        },
      }
    },
  }
  const bashTool: Tool = {
    name: 'bash',
    description: 'approval effect fixture',
    parameters: { type: 'object', properties: {} },
    display: { label: 'Bash' },
    async execute()
    {
      return {
        output: 'approved result',
        diff: 'approved diff',
        change: { path: 'second.ts', before: 'before', after: 'after' },
        repaired: true,
      }
    },
  }
  const catalog = new ToolCatalog({
    trustedTools: [searchTool, bashTool],
  })
  const executor = createExecutor(
    cwd,
    {
      search_code: 'always_allow',
      bash: 'require_approval',
    },
    todoState
  )
  const round = executor.prepare(
    [
      {
        type: 'function',
        function: {
          index: 0,
          name: 'Search-Code',
          arguments: { query: 'same' },
        },
      },
      {
        type: 'function',
        function: {
          index: 1,
          name: 'search_code',
          arguments: { query: 'same' },
        },
      },
      {
        type: 'function',
        function: { index: 2, name: 'bash', arguments: {} },
      },
    ],
    catalog
  )

  assert.equal(round.nameRepairs, 1)
  assert.deepEqual(
    round.storedCalls.map((call) => call.function.name),
    ['search_code', 'search_code', 'bash']
  )

  const calls: Array<{
    name: string
    id: number
    presentation?: ToolCallPresentation
  }> = []
  const results: string[] = []
  let approvalPresentation: ToolCallPresentation | undefined
  const execution = await executor.execute({
    model: 'test-model',
    round,
    allowance: allowanceFor(round),
    doomLoop: new DoomLoopDetector({ threshold: 2, window: 12 }),
    events: {
      onToolCall(name, _args, id, presentation)
      {
        calls.push({ name, id, presentation })
      },
      onToolApproval(_name, _args, presentation)
      {
        approvalPresentation = presentation
        return Promise.resolve(true)
      },
      onToolResult(name)
      {
        results.push(name)
        if (name === 'bash') throw new Error('tool-result view failed')
      },
    },
  })

  assert.equal(execution.status, 'failed')
  if (execution.status !== 'failed') return
  assert.match(execution.error.message, /tool-result view failed/)
  assert.equal(maxActive, 2)
  assert.deepEqual(
    calls.map(({ name, id }) => ({ name, id })),
    [
      { name: 'search_code', id: 0 },
      { name: 'search_code', id: 1 },
      { name: 'bash', id: 2 },
    ]
  )
  assert.deepEqual(results, ['search_code', 'search_code', 'bash'])
  assert.equal(calls[2]?.presentation, approvalPresentation)
  assert.equal(execution.outcome.toolResults.length, 3)
  assert.deepEqual(
    execution.outcome.effects.editDiffs.map(({ path, diff }) => [path, diff]),
    [
      ['first.ts', 'first diff'],
      ['second.ts', 'approved diff'],
    ]
  )
  assert.deepEqual(
    execution.outcome.effects.fileChanges.map((change) => change.path),
    ['first.ts', 'second.ts']
  )
  assert.deepEqual(execution.outcome.effects.todoChange, {
    before: [{ content: 'before', status: 'pending' }],
    after: [{ content: 'after', status: 'completed' }],
  })
  assert.deepEqual(execution.outcome.reliability, {
    validationFailures: 0,
    editRepairs: 1,
  })
  assert.deepEqual(execution.outcome.doomTrip, {
    kind: 'repeat-call',
    detail: 'search_code',
    count: 2,
  })
  assert.equal(Object.isFrozen(execution.outcome), true)
  assert.equal(Object.isFrozen(execution.outcome.toolResults), true)
  assert.equal(Object.isFrozen(execution.outcome.toolResults[0]), true)
  assert.equal(Object.isFrozen(execution.outcome.effects), true)
  assert.equal(Object.isFrozen(execution.outcome.effects.editDiffs), true)
  assert.equal(Object.isFrozen(execution.outcome.effects.fileChanges), true)
  assert.equal(Object.isFrozen(execution.outcome.effects.fileChanges[0]), true)
  assert.equal(Object.isFrozen(execution.outcome.effects.todoChange), true)
  assert.equal(
    Object.isFrozen(execution.outcome.effects.todoChange?.after),
    true
  )
  assert.equal(Object.isFrozen(execution.outcome.reliability), true)
  assert.equal(Object.isFrozen(execution.outcome.doomTrip), true)
  assert.equal(execution.outcome.aborted, false)
  assert.equal(seenContext?.cwd, cwd)
  assert.equal(seenContext?.ollamaHost, 'http://ollama.test')
  assert.equal(seenContext?.allowOutsideWorkspace, false)
  assert.equal(seenContext?.todoState, todoState)
})

test('ToolRoundExecutor stages every parallel mutation before result callbacks', async () =>
{
  const cwd = await tempDir('coral-tool-round-parallel-callback-')
  const firstChange = { path: 'first.ts', before: 'old', after: 'new' }
  const secondChange = { path: 'second.ts', before: null, after: 'created' }
  const secondTodo = {
    before: [{ content: 'before', status: 'pending' as const }],
    after: [{ content: 'after', status: 'completed' as const }],
  }
  let executions = 0
  const tool: Tool = {
    name: 'search_code',
    description: 'parallel callback fixture',
    parameters: { type: 'object', properties: {} },
    parallelSafe: true,
    async execute()
    {
      executions++
      if (executions === 1)
      {
        return { output: 'first', diff: 'first diff', change: firstChange }
      }
      return {
        output: 'second',
        diff: 'second diff',
        change: secondChange,
        todoChange: secondTodo,
        repaired: true,
      }
    },
  }
  const catalog = new ToolCatalog({ trustedTools: [tool] })
  const executor = createExecutor(cwd, { search_code: 'always_allow' })
  const round = executor.prepare(
    [
      { function: { name: 'search_code', arguments: { query: 'same' } } },
      { function: { name: 'search_code', arguments: { query: 'same' } } },
    ],
    catalog
  )
  const callIds: number[] = []
  const resultIds: number[] = []

  const execution = await executor.execute({
    model: 'test-model',
    round,
    allowance: allowanceFor(round),
    doomLoop: new DoomLoopDetector({ threshold: 2, window: 12 }),
    events: {
      onToolCall(_name, _args, id)
      {
        callIds.push(id)
      },
      onToolApproval()
      {
        return Promise.resolve(true)
      },
      onToolResult(_name, _result, _error, id)
      {
        resultIds.push(id)
        if (id === 0) throw new Error('first parallel callback failed')
      },
    },
  })

  assert.equal(execution.status, 'failed')
  if (execution.status !== 'failed') return
  assert.match(execution.error.message, /first parallel callback failed/)
  assert.equal(executions, 2)
  assert.deepEqual(callIds, [0, 1])
  assert.deepEqual(resultIds, [0])
  assert.equal(execution.outcome.toolResults.length, 2)
  assert.deepEqual(
    execution.outcome.effects.editDiffs.map(({ path, diff }) => [path, diff]),
    [
      ['first.ts', 'first diff'],
      ['second.ts', 'second diff'],
    ]
  )
  assert.deepEqual(
    execution.outcome.effects.fileChanges.map((change) => change.path),
    ['first.ts', 'second.ts']
  )
  assert.deepEqual(execution.outcome.effects.todoChange, secondTodo)
  assert.deepEqual(execution.outcome.reliability, {
    validationFailures: 0,
    editRepairs: 1,
  })
  assert.deepEqual(execution.outcome.doomTrip, {
    kind: 'repeat-call',
    detail: 'search_code',
    count: 2,
  })

  secondChange.path = 'mutated.ts'
  secondTodo.after[0]!.content = 'mutated'
  assert.equal(execution.outcome.effects.fileChanges[1]!.path, 'second.ts')
  assert.equal(execution.outcome.effects.todoChange?.after[0]?.content, 'after')
})

test('ToolRoundExecutor isolates validator failures and records a final-call abort', async () =>
{
  const cwd = await tempDir('coral-tool-round-validator-')
  const controller = new AbortController()
  let executions = 0
  const tool: Tool = {
    name: 'search_code',
    description: 'validator isolation fixture',
    parameters: { type: 'object', properties: {} },
    parallelSafe: true,
    validateArgs(args)
    {
      if (args.fail === true) throw new Error('validator exploded')
      return { ok: true, args }
    },
    async execute()
    {
      executions++
      controller.abort()
      return {
        output: 'successful sibling',
        diff: 'successful diff',
        change: { path: 'success.ts', before: 'old', after: 'new' },
      }
    },
  }
  const catalog = new ToolCatalog({ trustedTools: [tool] })
  const executor = createExecutor(cwd, { search_code: 'always_allow' })
  const round = executor.prepare(
    [
      { function: { name: 'search_code', arguments: { fail: true } } },
      { function: { name: 'search_code', arguments: { fail: false } } },
    ],
    catalog
  )
  const resultIds: number[] = []

  const execution = await executor.execute({
    model: 'test-model',
    round,
    allowance: allowanceFor(round),
    doomLoop: new DoomLoopDetector(),
    signal: controller.signal,
    events: {
      onToolCall()
      {},
      onToolApproval()
      {
        return Promise.resolve(true)
      },
      onToolResult(_name, _result, _error, id)
      {
        resultIds.push(id)
      },
    },
  })

  assert.equal(execution.status, 'settled')
  assert.equal(executions, 1)
  assert.equal(execution.outcome.aborted, true)
  assert.deepEqual(resultIds, [0, 1])
  assert.equal(execution.outcome.toolResults.length, 2)
  assert.match(execution.outcome.toolResults[0]!.content, /validator exploded/)
  assert.equal(execution.outcome.toolResults[1]!.content, 'successful sibling')
  assert.deepEqual(
    execution.outcome.effects.editDiffs.map(({ path, diff }) => [path, diff]),
    [['success.ts', 'successful diff']]
  )
  assert.deepEqual(execution.outcome.effects.fileChanges, [
    { path: 'success.ts', before: 'old', after: 'new' },
  ])
})

test('ToolRoundExecutor answers a malformed hosted call w/o approval and runs its sibling', async () =>
{
  const cwd = await tempDir('coral-tool-round-malformed-')
  const executed: string[] = []
  let approvals = 0
  const tool = (name: string, parallelSafe: boolean): Tool => ({
    name,
    description: 'malformed-arguments fixture',
    parameters: { type: 'object', properties: {} },
    parallelSafe,
    async execute()
    {
      executed.push(name)
      return { output: `${name} ran` }
    },
  })
  const catalog = new ToolCatalog({
    trustedTools: [tool('search_code', true), tool('bash', false)],
  })
  const executor = createExecutor(cwd, {
    search_code: 'always_allow',
    bash: 'require_approval',
  })
  const malformed = {
    [MALFORMED_TOOL_ARGUMENTS_KEY]:
      'OpenAI model sent malformed arguments for bash; the call was not run',
  }
  const round = executor.prepare(
    [
      { function: { name: 'bash', arguments: malformed } },
      { function: { name: 'search_code', arguments: malformed } },
      { function: { name: 'search_code', arguments: {} } },
    ],
    catalog
  )

  const execution = await executor.execute({
    model: 'test-model',
    round,
    allowance: allowanceFor(round),
    doomLoop: new DoomLoopDetector(),
    events: {
      onToolCall()
      {},
      onToolApproval()
      {
        approvals++
        return Promise.resolve(true)
      },
      onToolResult()
      {},
    },
  })

  assert.equal(execution.status, 'settled')
  assert.equal(approvals, 0)
  assert.deepEqual(executed, ['search_code'])
  const contents = execution.outcome.toolResults.map((result) => result.content)
  assert.match(contents[0]!, /^Error: .*malformed arguments for bash/)
  assert.match(contents[1]!, /^Error: .*malformed arguments/)
  assert.equal(contents[2], 'search_code ran')
})

test('ToolRoundExecutor fills every model reply after approval abort', async () =>
{
  const cwd = await tempDir('coral-tool-round-abort-')
  let bashExecutions = 0
  const readTool: Tool = {
    name: 'read_file',
    description: 'read fixture',
    parameters: { type: 'object', properties: {} },
    parallelSafe: true,
    async execute()
    {
      return { output: 'read result' }
    },
  }
  const bashTool: Tool = {
    name: 'bash',
    description: 'approval fixture',
    parameters: { type: 'object', properties: {} },
    async execute()
    {
      bashExecutions++
      return { output: 'unexpected' }
    },
  }
  const catalog = new ToolCatalog({
    trustedTools: [readTool, bashTool],
  })
  const executor = createExecutor(cwd, {
    read_file: 'always_allow',
    bash: 'require_approval',
  })
  const round = executor.prepare(
    [
      {
        type: 'function',
        function: { name: 'read_file', arguments: {} },
      },
      {
        type: 'function',
        function: { name: 'bash', arguments: {} },
      },
      {
        type: 'function',
        function: { name: 'read_file', arguments: {} },
      },
    ],
    catalog
  )
  const controller = new AbortController()
  const calls: string[] = []
  const results: string[] = []

  const execution = await executor.execute({
    model: 'test-model',
    round,
    allowance: allowanceFor(round),
    doomLoop: new DoomLoopDetector(),
    signal: controller.signal,
    events: {
      onToolCall(name)
      {
        calls.push(name)
      },
      onToolApproval()
      {
        controller.abort()
        return new Promise<boolean>(() =>
        {})
      },
      onToolResult(name)
      {
        results.push(name)
      },
    },
  })

  assert.equal(execution.status, 'settled')
  assert.equal(execution.outcome.aborted, true)
  assert.equal(execution.outcome.toolResults.length, 3)
  assert.deepEqual(
    execution.outcome.toolResults.map((message) => message.tool_name),
    ['read_file', 'bash', 'read_file']
  )
  assert.match(execution.outcome.toolResults[1]?.content ?? '', /interrupted/i)
  assert.match(execution.outcome.toolResults[2]?.content ?? '', /interrupted/i)
  assert.deepEqual(calls, ['read_file', 'bash'])
  assert.deepEqual(results, ['read_file', 'bash'])
  assert.equal(bashExecutions, 0)
})

test('rejection reasons are sanitized, flattened, capped, and quoted after a stable prefix', () =>
{
  assert.deepEqual(normalizeApprovalDecision(false), { approved: false })
  assert.deepEqual(normalizeApprovalDecision(true), { approved: true })
  assert.deepEqual(normalizeApprovalDecision({ approved: true, reason: 'x' }), {
    approved: true,
  })
  assert.deepEqual(
    normalizeApprovalDecision({ approved: false, reason: ' \t ' }),
    { approved: false }
  )
  assert.deepEqual(
    normalizeApprovalDecision({
      approved: false,
      reason: 'use rg\n\x1b[31minstead',
    }),
    { approved: false, reason: 'use rg instead' }
  )
  const capped = normalizeApprovalDecision({
    approved: false,
    reason: 'z'.repeat(600),
  })
  assert.equal(capped.reason?.length, 500)
  assert.equal(rejectionError(), 'Tool call rejected by user')
  assert.equal(
    rejectionError('use rg instead'),
    'Tool call rejected by user: "use rg instead". Adjust your approach to follow this feedback instead of retrying the same call.'
  )
})

function writeCall(path: string, content = 'must not land\n')
{
  return {
    type: 'function' as const,
    function: { name: 'write_file', arguments: { path, content } },
  }
}

test('ToolRoundExecutor gates protected and outside-workspace writes with flags before disk effects', async () =>
{
  const cwd = await tempDir('coral-tool-round-write-policy-')
  const outside = await tempDir('coral-tool-round-write-outside-')
  await mkdir(join(cwd, '.git', 'hooks'), { recursive: true })

  const hook = join(cwd, '.git', 'hooks', 'pre-commit')
  const policyFile = join(cwd, '.coral.json')
  const declinedOutside = join(outside, 'declined.txt')
  const approvedOutside = join(outside, 'approved.txt')
  const safe = join(cwd, 'ok.txt')

  const catalog = new ToolCatalog({ trustedTools: [writeTool] })
  const executor = createExecutor(cwd, { write_file: 'always_allow' })
  const round = executor.prepare(
    [
      writeCall(hook, '#!/bin/sh\necho bad\n'),
      writeCall(policyFile, '{"permissions":{}}\n'),
      writeCall(declinedOutside, 'blocked\n'),
      writeCall(approvedOutside, 'approved outside\n'),
      writeCall(safe, 'safe\n'),
    ],
    catalog
  )

  const approvals: Array<{
    path: string
    promoted: boolean | undefined
    protectedPath: boolean | undefined
    existedBeforeApproval: boolean
  }> = []

  const execution = await executor.execute({
    model: 'test-model',
    round,
    allowance: allowanceFor(round),
    doomLoop: new DoomLoopDetector(),
    events: {
      onToolCall()
      {},
      onToolApproval(
        _name,
        args,
        _presentation,
        _callId,
        promoted,
        protectedPath
      )
      {
        const path = String(args.path)
        approvals.push({
          path,
          promoted,
          protectedPath,
          existedBeforeApproval: existsSync(path),
        })
        return Promise.resolve(path === approvedOutside)
      },
      onToolResult()
      {},
    },
  })

  assert.equal(execution.status, 'settled')
  assert.deepEqual(approvals, [
    {
      path: hook,
      promoted: false,
      protectedPath: true,
      existedBeforeApproval: false,
    },
    {
      path: policyFile,
      promoted: false,
      protectedPath: true,
      existedBeforeApproval: false,
    },
    {
      path: declinedOutside,
      promoted: true,
      protectedPath: false,
      existedBeforeApproval: false,
    },
    {
      path: approvedOutside,
      promoted: true,
      protectedPath: false,
      existedBeforeApproval: false,
    },
  ])
  assert.equal(existsSync(hook), false)
  assert.equal(existsSync(policyFile), false)
  assert.equal(existsSync(declinedOutside), false)
  assert.match(execution.outcome.toolResults[0]?.content ?? '', /rejected/i)
  assert.match(execution.outcome.toolResults[1]?.content ?? '', /rejected/i)
  assert.match(execution.outcome.toolResults[2]?.content ?? '', /rejected/i)
  assert.equal(await readFile(approvedOutside, 'utf-8'), 'approved outside\n')
  assert.equal(await readFile(safe, 'utf-8'), 'safe\n')
})

test('ToolRoundExecutor stops subsequent tool dispatch when cancelled during an earlier tool', async () =>
{
  const cwd = await tempDir('coral-tool-round-cancel-next-')
  const late = join(cwd, 'late.txt')
  const firstEntered = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  const bashTool: Tool = {
    name: 'bash',
    description: 'gated bash fixture',
    parameters: { type: 'object', properties: {} },
    async execute()
    {
      firstEntered.resolve()
      await releaseFirst.promise
      return { output: 'first finished' }
    },
  }
  const catalog = new ToolCatalog({ trustedTools: [bashTool, writeTool] })
  const executor = createExecutor(cwd, {
    bash: 'always_allow',
    write_file: 'always_allow',
  })
  const round = executor.prepare(
    [
      { type: 'function', function: { name: 'bash', arguments: {} } },
      {
        type: 'function',
        function: {
          name: 'write_file',
          arguments: { path: late, content: 'should not write\n' },
        },
      },
    ],
    catalog
  )

  const controller = new AbortController()
  const calls: string[] = []
  const started: number[] = []
  const results: string[] = []
  const skipped: Array<{ name: string; id: number; error: string }> = []

  const run = executor.execute({
    model: 'test-model',
    round,
    allowance: allowanceFor(round),
    doomLoop: new DoomLoopDetector(),
    signal: controller.signal,
    events: {
      onToolCall(name)
      {
        calls.push(name)
      },
      onToolStart(id)
      {
        started.push(id)
      },
      onToolApproval()
      {
        return Promise.resolve(true)
      },
      onToolResult(name)
      {
        results.push(name)
      },
      onToolSkipped(name, _args, id, error)
      {
        skipped.push({ name, id, error })
      },
    },
  })

  try
  {
    await withDeadline(firstEntered.promise, 'the first tool')
  }
  finally
  {
    controller.abort()
    releaseFirst.resolve()
  }
  const execution = await withDeadline(run, 'the interrupted tool round')

  assert.equal(execution.status, 'settled')
  assert.equal(execution.outcome.aborted, true)
  assert.deepEqual(calls, ['bash'])
  assert.deepEqual(started, [0])
  assert.deepEqual(results, ['bash'])
  assert.deepEqual(skipped, [
    { name: 'write_file', id: 1, error: 'Tool call interrupted' },
  ])
  assert.equal(existsSync(late), false)
  assert.equal(execution.outcome.toolResults.length, 2)
  assert.equal(execution.outcome.toolResults[0]?.content, 'first finished')
  assert.match(execution.outcome.toolResults[1]?.content ?? '', /interrupted/i)
})

for (const boundary of [
  'serial call',
  'parallel call',
  'start',
  'approval',
] as const)
{
  test(`ToolRoundExecutor stops before execution on abort at ${boundary}`, async () =>
  {
    const cwd = await tempDir('coral-round-cancel-')
    const targets = [join(cwd, 'first.txt'), join(cwd, 'second.txt')]
    const parallel = boundary === 'parallel call'
    let executions = 0
    const search: Tool = {
      name: 'search_code',
      description: 'parallel abort fixture',
      parameters: { type: 'object', properties: {} },
      parallelSafe: true,
      async execute()
      {
        executions++
        return { output: 'unexpected' }
      },
    }
    const executor = createExecutor(cwd, {
      search_code: 'always_allow',
      write_file: boundary === 'start' ? 'always_allow' : 'require_approval',
    })
    const catalog = new ToolCatalog({
      trustedTools: [parallel ? search : writeTool],
    })
    const round = executor.prepare(
      targets.map((path) =>
        parallel
          ? {
              type: 'function' as const,
              function: { name: search.name, arguments: {} },
            }
          : writeCall(path)
      ),
      catalog
    )
    const controller = new AbortController()
    const calls: number[] = []
    const started: number[] = []
    const results: Array<{ id: number; error: string | undefined }> = []
    const skipped: number[] = []
    let approvals = 0
    const approvalEntered = Promise.withResolvers<void>()
    const approval = Promise.withResolvers<boolean>()

    const run = executor.execute({
      model: 'test-model',
      round,
      allowance: allowanceFor(round),
      doomLoop: new DoomLoopDetector(),
      signal: controller.signal,
      events: {
        onToolCall(_name, _args, id)
        {
          calls.push(id)
          if (boundary === 'serial call' || parallel) controller.abort()
        },
        onToolStart(id)
        {
          started.push(id)
          if (boundary === 'start') controller.abort()
        },
        onToolApproval()
        {
          approvals++
          approvalEntered.resolve()
          return approval.promise
        },
        onToolResult(_name, _result, error, id)
        {
          results.push({ id, error })
        },
        onToolSkipped(_name, _args, id)
        {
          skipped.push(id)
        },
      },
    })
    if (boundary === 'approval')
    {
      await withDeadline(approvalEntered.promise, 'write approval')
      // raceAbort has already subscribed. abort after it accepts the reply
      // but before dispatch resumes to execute the approved write
      const aborted = approval.promise.then(() => controller.abort())
      approval.resolve(true)
      await aborted
    }
    const execution = await withDeadline(run, 'interrupted tool settlement')
    assert.equal(execution.status, 'settled')
    assert.equal(execution.outcome.aborted, true)
    assert.equal(approvals, boundary === 'approval' ? 1 : 0)
    assert.deepEqual(started, boundary === 'start' ? [0] : [])
    if (boundary === 'start')
    {
      assert.deepEqual(calls, [0])
      assert.deepEqual(results, [{ id: 0, error: 'Tool call interrupted' }])
      assert.deepEqual(skipped, [1])
    }
    assert.equal(executions, 0)
    for (const path of targets) assert.equal(existsSync(path), false)
    assert.equal(execution.outcome.toolResults.length, 2)
    for (const result of execution.outcome.toolResults)
      assert.match(result.content, /interrupted/i)
  })
}
