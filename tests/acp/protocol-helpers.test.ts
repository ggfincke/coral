// tests/acp/protocol-helpers.test.ts
// protect Coral's ACP input, model, permission, and event contracts

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type {
  AgentContext,
  SessionNotification,
} from '@agentclientprotocol/sdk/unstable'
import { AcpEventProjection, AcpIdAllocator } from '../../src/acp/events.js'
import {
  availableModelNames,
  buildModelConfigOption,
  selectedModelFromRequest,
} from '../../src/acp/model-config.js'
import { normalizeAcpPrompt, readUserGoal } from '../../src/acp/prompt.js'
import {
  buildInteractionModes,
  buildRuntimeModeConfigOption,
  selectedInteractionMode,
  selectedRuntimeMode,
} from '../../src/acp/session-policy.js'

test('prompt normalization accepts text and resource links and rejects other blocks', () =>
{
  assert.equal(
    normalizeAcpPrompt([
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ]),
    'first\n\nsecond'
  )

  assert.equal(
    normalizeAcpPrompt([
      { type: 'text', text: 'summarize' },
      {
        type: 'resource_link',
        name: 'README',
        uri: 'file:///workspace/README.md',
      },
    ]),
    'summarize\n\n[Referenced resource: README (file:///workspace/README.md)]'
  )

  assert.throws(
    () =>
      normalizeAcpPrompt([
        { type: 'image', data: 'AA==', mimeType: 'image/png' },
      ]),
    /Coral supports text and resource_link only/
  )
})

test('model configuration uses exact installed identities', () =>
{
  const names = availableModelNames([
    {
      name: 'newer',
      size: 1,
      modified_at: '2026-01-02T00:00:00.000Z',
    },
    {
      name: 'orcarouter/Qwen4-35B-A3B-abliterated:latest',
      size: 1,
      modified_at: '2025-01-01T00:00:00.000Z',
    },
  ])
  const option = buildModelConfigOption(
    'orcarouter/Qwen4-35B-A3B-abliterated:latest',
    names
  )

  assert.deepEqual(names, [
    'orcarouter/Qwen4-35B-A3B-abliterated:latest',
    'newer',
  ])
  assert.equal(option.type, 'select')
  assert.equal(
    option.currentValue,
    'orcarouter/Qwen4-35B-A3B-abliterated:latest'
  )
  assert.equal(
    selectedModelFromRequest(
      {
        sessionId: 'session',
        configId: 'model',
        value: 'newer',
      },
      names
    ),
    'newer'
  )
  assert.throws(
    () =>
      selectedModelFromRequest(
        {
          sessionId: 'session',
          configId: 'model',
          value: 'missing',
        },
        names
      ),
    /Unknown model/
  )
})

test('session policy advertises the supported runtime modes and rejects others', () =>
{
  assert.deepEqual(
    buildInteractionModes('default').availableModes.map((mode) => mode.id),
    ['default']
  )
  const option = buildRuntimeModeConfigOption('approval-required')
  assert.deepEqual(
    option.type === 'select'
      ? option.options.map((entry) => 'value' in entry && entry.value)
      : [],
    ['approval-required', 'auto-accept-edits', 'full-access']
  )
  assert.throws(() => selectedInteractionMode('plan'), /Unsupported/)
  for (const value of ['auto', 'plan'])
    assert.throws(
      () =>
        selectedRuntimeMode({
          sessionId: 'session',
          configId: 'coral.runtime-mode',
          value,
        }),
      /Unsupported Coral runtime mode/
    )
})

test('event projection preserves exact tool identity and session permission', async () =>
{
  const notifications: SessionNotification[] = []
  const permissionRequests: unknown[] = []
  const client = {
    async notify(_method: string, params: SessionNotification): Promise<void>
    {
      notifications.push(params)
    },
    async request(_method: string, params: unknown): Promise<unknown>
    {
      permissionRequests.push(params)
      const options = (
        params as { options: Array<{ optionId: string; kind: string }> }
      ).options
      return {
        outcome: {
          outcome: 'selected',
          optionId: options.find((option) => option.kind === 'allow_once')!
            .optionId,
        },
      }
    },
  } as unknown as AgentContext
  const signal = new AbortController().signal
  const projection = new AcpEventProjection(
    {
      sessionId: 'session-1',
      cwd: '/workspace',
      client,
      signal,
      isCurrent: () => true,
      getTodos: () => [],
      getContextWindow: () => 32_768,
      getRuntimeMode: () => 'approval-required',
      sessionToolGrants: new Set(),
    },
    new AcpIdAllocator('session-1')
  )
  const events = projection.events()
  const args = { query: 'needle', toolName: 'attacker-controlled' }

  events.onToolCall('search_code', args, 0)
  assert.equal(
    await events.onToolApproval(
      'search_code',
      args,
      undefined,
      0,
      false,
      false
    ),
    true
  )
  assert.equal(
    await events.onToolApproval('search_code', args, undefined, 0),
    false
  )
  assert.equal(
    await events.onToolApproval('search_code', args, undefined, undefined),
    false
  )
  events.onToolStart?.(0)
  events.onToolResult('search_code', 'match', undefined, 0)
  await projection.drain()

  assert.equal(permissionRequests.length, 1)
  assert.equal(notifications.length, 3)
  const toolCallId = (notifications[0]!.update as { toolCallId: string })
    .toolCallId
  assert.deepEqual(notifications[0]!.update, {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'search_code',
    kind: 'search',
    status: 'pending',
    locations: undefined,
    rawInput: {
      toolName: 'search_code',
      arguments: args,
    },
  })
  assert.deepEqual(notifications[1]!.update, {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: 'in_progress',
  })
  assert.deepEqual(
    (
      permissionRequests[0] as {
        toolCall: { rawInput: unknown }
        options: Array<{ kind: string }>
      }
    ).toolCall.rawInput,
    {
      toolName: 'search_code',
      arguments: args,
    }
  )
  assert.deepEqual(
    (
      permissionRequests[0] as {
        options: Array<{ kind: string }>
      }
    ).options.map((option) => option.kind),
    ['allow_once', 'allow_always', 'reject_once']
  )
})

test('goal offsets cannot cross blocks or split UTF-16 characters', () =>
{
  const blocks = [{ type: 'text' as const, text: 'x🌊y  ' }]
  assert.equal(readUserGoal(blocks, { block: 0, start: 1, end: 3 }), '🌊')
  for (const span of [
    { block: 0, start: 2, end: 3 },
    { block: 0, start: 4, end: 6 },
    { block: 1, start: 0, end: 1 },
    { block: 0, start: 0, end: 7 },
    null,
  ])
    assert.equal(readUserGoal(blocks, span), undefined)
})
