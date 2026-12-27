// tests/providers/google-wire.test.ts
// verify Gemini wire mapping, streaming client, and model filter

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { GoogleClient } from '../../src/providers/google/client.js'
import {
  billingUsageFrom,
  finalChunkFrom,
  GOOGLE_PROVIDER,
  GoogleMessageCollector,
  toGoogleContents,
  toGoogleRequest,
} from '../../src/providers/google/wire.js'
import {
  INTERRUPTED_TOOL_RESULT,
  RejectedKeyError,
} from '../../src/providers/hosted-wire.js'
import { estimateRequestCost } from '../../src/providers/pricing.js'
import type {
  ChatResponse,
  ModelRequestMessage,
  OllamaTool,
  ProviderState,
} from '../../src/types/inference.js'
import { withFetch } from '../helpers/fetch.js'

const MODEL = 'gemini-helium'
const FAKE_KEY = 'AIza-test-fake-key-do-not-use'
const TEST_SETTINGS = {
  apiKey: FAKE_KEY,
  apiKeySource: 'GEMINI_API_KEY',
  effort: 'high' as const,
  maxContextTokens: 200_000,
}

const READ_TOOL: OllamaTool = {
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read a file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
}

const CURRENT_CHAT_MODELS = [
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview-customtools',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-helium',
]

function collectFrames(frames: readonly unknown[], messageIndex = 0)
{
  const collector = new GoogleMessageCollector(messageIndex)
  const chunks: ChatResponse[] = []
  for (const frame of frames) chunks.push(...collector.add(frame))
  return { chunks, message: collector.finish() }
}

function sseResponse(frames: readonly unknown[]): Response
{
  const body = frames
    .map((frame) => `data: ${JSON.stringify(frame)}\r\n\r\n`)
    .join('')
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('parallel calls and signed empty text replay verbatim with stored call identities', () =>
{
  const { chunks, message } = collectFrames([
    {
      candidates: [
        { content: { parts: [{ text: 'checking both', thought: true }] } },
      ],
    },
    {
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: {
                  id: 'call_a',
                  name: 'ReadFile',
                  args: { path: 'a.ts' },
                },
                thoughtSignature: 'sig-1',
              },
            ],
          },
        },
      ],
    },
    {
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: { id: 'call_b', name: 'list_files', args: {} },
              },
            ],
          },
        },
      ],
    },
    {
      candidates: [
        {
          content: { parts: [{ text: '', thoughtSignature: 'sig-end' }] },
          finishReason: 'STOP',
        },
      ],
    },
  ])

  assert.deepEqual(
    chunks.map((chunk) => chunk.message.thinking),
    ['checking both']
  )
  const terminal = finalChunkFrom(message, MODEL)
  assert.equal(terminal.done, true)
  assert.equal(terminal.done_reason, undefined)
  assert.deepEqual(terminal.message.tool_calls, [
    {
      id: 'call_a',
      type: 'function',
      function: { name: 'ReadFile', arguments: { path: 'a.ts' } },
    },
    {
      id: 'call_b',
      type: 'function',
      function: { name: 'list_files', arguments: {} },
    },
  ])
  const expectedParts = [
    {
      functionCall: {
        id: 'call_a',
        name: 'ReadFile',
        args: { path: 'a.ts' },
      },
      thoughtSignature: 'sig-1',
    },
    { functionCall: { id: 'call_b', name: 'list_files', args: {} } },
    { text: '', thoughtSignature: 'sig-end' },
  ]
  assert.deepEqual(terminal.message.providerState, {
    provider: GOOGLE_PROVIDER,
    model: MODEL,
    items: expectedParts,
  })

  // Coral can repair a stored call name while replay must echo the signed one
  const repairedCalls = terminal.message.tool_calls!.map((call, index) =>
    index === 0
      ? { ...call, function: { ...call.function, name: 'read_file' } }
      : call
  )
  const request = toGoogleRequest(
    {
      model: MODEL,
      tools: [READ_TOOL],
      messages: [
        { role: 'system', content: 'base prompt' },
        { role: 'user', content: 'inspect a.ts' },
        {
          role: 'assistant',
          content: '',
          thinking: 'checking both',
          tool_calls: repairedCalls,
          providerState: terminal.message.providerState,
        },
        { role: 'tool', tool_name: 'read_file', content: 'file body' },
        { role: 'system', content: '## Git Context' },
        { role: 'tool', tool_name: 'list_files', content: 'Error: missing' },
      ],
    },
    'high'
  )

  assert.deepEqual(request.systemInstruction, {
    parts: [{ text: 'base prompt' }],
  })
  assert.deepEqual(request.contents[1], {
    role: 'model',
    parts: expectedParts,
  })
  assert.deepEqual(request.contents[2], {
    role: 'user',
    parts: [
      {
        functionResponse: {
          id: 'call_a',
          name: 'ReadFile',
          response: { output: 'file body' },
        },
      },
      {
        functionResponse: {
          id: 'call_b',
          name: 'list_files',
          response: { error: 'Error: missing' },
        },
      },
      { text: '## Git Context' },
    ],
  })
})

test('rebuilt turns add skip signatures per round, Coral ids, interrupted errors, and tool-free text', () =>
{
  const buildHistory = (
    providerState?: ProviderState
  ): ModelRequestMessage[] => [
    { role: 'system', content: 'base prompt' },
    { role: 'user', content: 'inspect files' },
    {
      role: 'assistant',
      content: '',
      thinking: 'unsigned summary',
      tool_calls: [
        { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
        { function: { name: 'list_files', arguments: {} } },
      ],
      ...(providerState && { providerState }),
    },
    { role: 'tool', tool_name: 'read_file', content: 'body of a' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_r2',
          function: { name: 'grep', arguments: { pattern: 'TODO' } },
        },
        { function: { name: 'read_file', arguments: { path: 'b.ts' } } },
      ],
      ...(providerState && { providerState }),
    },
    { role: 'tool', tool_name: 'grep', content: 'a.ts:1' },
    { role: 'tool', tool_name: 'read_file', content: 'body of b' },
  ]

  const nonReplayable: (ProviderState | undefined)[] = [
    undefined,
    {
      provider: GOOGLE_PROVIDER,
      model: 'gemini-4-carbon',
      items: [{ text: 'stale', thoughtSignature: 'sig-other-model' }],
    },
    {
      provider: 'anthropic',
      model: MODEL,
      items: [{ text: 'stale', thoughtSignature: 'sig-other-provider' }],
    },
  ]

  for (const state of nonReplayable)
  {
    const { contents } = toGoogleContents(buildHistory(state), MODEL)
    assert.deepEqual(contents, [
      { role: 'user', parts: [{ text: 'inspect files' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'coral_2_0',
              name: 'read_file',
              args: { path: 'a.ts' },
            },
            thoughtSignature: 'skip_thought_signature_validator',
          },
          {
            functionCall: {
              id: 'coral_2_1',
              name: 'list_files',
              args: {},
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'coral_2_0',
              name: 'read_file',
              response: { output: 'body of a' },
            },
          },
          {
            functionResponse: {
              id: 'coral_2_1',
              name: 'list_files',
              response: { error: INTERRUPTED_TOOL_RESULT },
            },
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call_r2',
              name: 'grep',
              args: { pattern: 'TODO' },
            },
            thoughtSignature: 'skip_thought_signature_validator',
          },
          {
            functionCall: {
              id: 'coral_4_1',
              name: 'read_file',
              args: { path: 'b.ts' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_r2',
              name: 'grep',
              response: { output: 'a.ts:1' },
            },
          },
          {
            functionResponse: {
              id: 'coral_4_1',
              name: 'read_file',
              response: { output: 'body of b' },
            },
          },
        ],
      },
    ])
  }

  const validState: ProviderState = {
    provider: GOOGLE_PROVIDER,
    model: MODEL,
    items: [
      {
        functionCall: { id: 'call_live', name: 'read_file', args: {} },
        thoughtSignature: 'sig-live',
      },
    ],
  }
  const toolFree = toGoogleRequest(
    { model: MODEL, messages: buildHistory(validState) },
    'high'
  )
  assert.equal(toolFree.tools, undefined)
  for (const turn of toolFree.contents)
  {
    for (const part of turn.parts)
    {
      assert.equal('functionCall' in part, false)
      assert.equal('functionResponse' in part, false)
    }
  }
  assert.deepEqual(toolFree.contents[1], {
    role: 'model',
    parts: [
      { text: '[Called tool read_file with {"path":"a.ts"}]' },
      { text: '[Called tool list_files with {}]' },
    ],
  })
  assert.deepEqual(toolFree.contents[2], {
    role: 'user',
    parts: [{ text: 'Tool result (read_file):\nbody of a' }],
  })
})

test('finish reasons enforce truncation and errors while allowing unknown parts and missing args', () =>
{
  const stopped = collectFrames([
    {
      candidates: [
        {
          content: {
            parts: [
              {
                executableCode: { language: 'PYTHON', code: 'print(1)' },
                unknownExtra: 42,
              },
              { text: 'ok', citationMetadata: { sources: [] } },
              {
                functionCall: { id: 'call_empty', name: 'git_status' },
                thoughtSignature: 'sig-1',
                futureFlag: true,
              },
            ],
          },
          finishReason: 'STOP',
        },
      ],
    },
  ])
  assert.deepEqual(
    stopped.chunks.map((chunk) => chunk.message.content),
    ['ok']
  )
  const normal = finalChunkFrom(stopped.message, MODEL)
  assert.equal(normal.done, true)
  assert.equal(normal.done_reason, undefined)
  assert.deepEqual(normal.message.tool_calls, [
    {
      id: 'call_empty',
      type: 'function',
      function: { name: 'git_status', arguments: {} },
    },
  ])
  assert.deepEqual(normal.message.providerState?.items, [
    { text: 'ok' },
    {
      functionCall: { id: 'call_empty', name: 'git_status', args: {} },
      thoughtSignature: 'sig-1',
    },
  ])

  for (const finishReason of ['MAX_TOKENS', 'CONTINUATION'] as const)
  {
    const { message } = collectFrames([
      {
        candidates: [
          {
            content: {
              parts: [
                { text: 'partial', thoughtSignature: 'sig-text' },
                {
                  functionCall: {
                    id: 'call_cut',
                    name: 'write_file',
                    args: { path: 'x.ts' },
                  },
                  thoughtSignature: 'sig-call',
                },
              ],
            },
            finishReason,
          },
        ],
      },
    ])
    const cut = finalChunkFrom(message, MODEL)
    assert.equal(cut.done_reason, 'length', finishReason)
    assert.equal(cut.message.tool_calls, undefined, finishReason)
    assert.deepEqual(
      cut.message.providerState?.items,
      [{ text: 'partial', thoughtSignature: 'sig-text' }],
      finishReason
    )
  }

  for (const [frames, pattern] of [
    [[{ candidates: [{ finishReason: 'SAFETY' }] }], /unfinished \(SAFETY\)/],
    [
      [{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }],
      /blocked the prompt \(PROHIBITED_CONTENT\)/,
    ],
    [
      [{ candidates: [{ content: { parts: [{ text: 'cut off' }] } }] }],
      /without a finish reason/,
    ],
  ] as const)
  {
    const { message } = collectFrames(frames)
    assert.throws(() => finalChunkFrom(message, MODEL), pattern)
  }
})

test('usage uses last cumulative counts, first modelVersion, and incomplete flags', () =>
{
  const { message } = collectFrames([
    {
      modelVersion: 'models/gemini-4-carbon',
      candidates: [{ content: { parts: [{ text: 'hi' }] } }],
      usageMetadata: {
        promptTokenCount: 1_000,
        cachedContentTokenCount: 400,
        candidatesTokenCount: 10,
        thoughtsTokenCount: 25,
      },
    },
    {
      modelVersion: '3.1-flash-lite-05-2026',
      candidates: [
        { content: { parts: [{ text: ' there' }] }, finishReason: 'STOP' },
      ],
      usageMetadata: {
        promptTokenCount: 1_000,
        cachedContentTokenCount: 400,
        candidatesTokenCount: 50,
        thoughtsTokenCount: 120,
        serviceTier: 'STANDARD',
      },
    },
  ])

  // a distinct requested id ensures the first modelVersion won over fallback
  assert.deepEqual(billingUsageFrom(message, 'gemini-requested'), {
    model: 'google/gemini-4-carbon',
    serviceTier: 'standard',
    inputTokens: 600,
    cacheReadTokens: 400,
    cacheWriteShortTokens: 0,
    cacheWriteLongTokens: 0,
    outputTokens: 170,
  })
  const terminal = finalChunkFrom(message, 'gemini-4-carbon')
  assert.equal(terminal.prompt_eval_count, 1_000)
  assert.equal(terminal.cached_prompt_count, 400)
  assert.equal(terminal.eval_count, 170)

  const truncated = collectFrames([
    {
      modelVersion: '3.1-flash-lite-05-2026',
      candidates: [{ content: { parts: [{ text: 'half' }] } }],
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 15 },
    },
  ])
  const incompleteUsage = billingUsageFrom(truncated.message, 'gemini-4-carbon')
  assert.equal(incompleteUsage?.model, 'google/gemini-4-carbon')
  assert.equal(incompleteUsage?.incomplete, true)

  const blocked = collectFrames([
    {
      modelVersion: 'gemini-helium',
      promptFeedback: { blockReason: 'SAFETY' },
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 0 },
    },
  ])
  assert.equal(billingUsageFrom(blocked.message, MODEL)?.incomplete, undefined)
})

test('client decodes split multi-byte CRLF streams and emits usage once before blocked errors', async () =>
{
  const client = new GoogleClient(TEST_SETTINGS)
  // two frames, since a lone frame still parses when CRLF splitting is broken
  const payload =
    'data: {"candidates":[{"content":{"parts":[{"text":"café 🚀"}]}}]}\r\n\r\n' +
    'data: {"candidates":[{"content":{"parts":[{"text":" go"}]},"finishReason":"STOP"}]}\r\n\r\n'
  const bytes = new TextEncoder().encode(payload)
  const rocketByte = bytes.indexOf(0xf0)
  const crByte = bytes.indexOf(0x0d)
  assert.ok(rocketByte > 0 && crByte > rocketByte)

  await withFetch(
    (input, init) =>
    {
      assert.equal(
        String(input),
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:streamGenerateContent?alt=sse'
      )
      assert.equal(
        (init?.headers as Record<string, string>)['x-goog-api-key'],
        FAKE_KEY
      )
      const stream = new ReadableStream<Uint8Array>({
        start(controller)
        {
          // split inside the 4-byte UTF-8 emoji and between CR and LF
          controller.enqueue(bytes.subarray(0, rocketByte + 2))
          controller.enqueue(bytes.subarray(rocketByte + 2, crByte + 1))
          controller.enqueue(bytes.subarray(crByte + 1))
          controller.close()
        },
      })
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
    async () =>
    {
      const chunks: ChatResponse[] = []
      for await (const chunk of client.chatStream({
        model: MODEL,
        messages: [{ role: 'user', content: 'hi' }],
      }))
        chunks.push(chunk)
      assert.equal(
        chunks.map((chunk) => chunk.message.content).join(''),
        'café 🚀 go'
      )
      assert.equal(chunks.at(-1)?.done, true)
    }
  )

  await withFetch(
    () =>
      sseResponse([
        {
          modelVersion: MODEL,
          promptFeedback: { blockReason: 'SAFETY' },
          usageMetadata: {
            promptTokenCount: 500,
            cachedContentTokenCount: 100,
            candidatesTokenCount: 0,
            thoughtsTokenCount: 0,
          },
        },
      ]),
    async () =>
    {
      const chunks: ChatResponse[] = []
      await assert.rejects(async () =>
      {
        for await (const chunk of client.chatStream({
          model: MODEL,
          messages: [{ role: 'user', content: 'blocked' }],
        }))
          chunks.push(chunk)
      }, /blocked the prompt \(SAFETY\)/)

      const billed = chunks.filter((chunk) => chunk.billingUsage !== undefined)
      assert.equal(billed.length, 1)
      assert.deepEqual(billed[0]!.billingUsage, {
        model: 'google/gemini-helium',
        serviceTier: 'standard',
        inputTokens: 400,
        cacheReadTokens: 100,
        cacheWriteShortTokens: 0,
        cacheWriteLongTokens: 0,
        outputTokens: 0,
      })
    }
  )
})

test('client retries 503, fails fast on long 429 RetryInfo, and rejects invalid keys without leaking them', async () =>
{
  const client = new GoogleClient(TEST_SETTINGS)

  let attempts = 0
  await withFetch(
    () =>
    {
      attempts++
      if (attempts === 1)
      {
        return new Response(
          JSON.stringify({
            error: {
              code: 503,
              message: 'high demand',
              status: 'UNAVAILABLE',
            },
          }),
          {
            status: 503,
            headers: {
              'content-type': 'text/event-stream',
              'retry-after': '0',
            },
          }
        )
      }
      return sseResponse([
        {
          candidates: [
            {
              content: { parts: [{ text: 'recovered' }] },
              finishReason: 'STOP',
            },
          ],
        },
      ])
    },
    async () =>
    {
      const chunks: ChatResponse[] = []
      for await (const chunk of client.chatStream({
        model: MODEL,
        messages: [{ role: 'user', content: 'retry' }],
      }))
        chunks.push(chunk)
      assert.equal(attempts, 2)
      assert.equal(
        chunks.map((chunk) => chunk.message.content).join(''),
        'recovered'
      )
      assert.equal(chunks.at(-1)?.done, true)
    }
  )

  attempts = 0
  await withFetch(
    () =>
    {
      attempts++
      return new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded',
            status: 'RESOURCE_EXHAUSTED',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                retryDelay: '49721s',
              },
            ],
          },
        }),
        { status: 429, headers: { 'content-type': 'text/event-stream' } }
      )
    },
    async () =>
    {
      await assert.rejects(async () =>
      {
        // a client that slept on the hint would be cut here & fail to reject
        for await (const chunk of client.chatStream(
          { model: MODEL, messages: [{ role: 'user', content: 'quota' }] },
          AbortSignal.timeout(5_000)
        ))
          void chunk
      }, /rate limit hit \(429\).*retry in 829 minutes/)
      assert.equal(attempts, 1)
    }
  )

  // the reason alone must mark a bad key, & a 403 quotes Google's own message
  for (const [status, message, reason, shown] of [
    [400, 'Request refused', 'API_KEY_INVALID', /from GEMINI_API_KEY \(400\)/],
    [403, `Key ${FAKE_KEY} is blocked`, 'KEY_BLOCKED', /Key \[redacted\] is/],
  ] as const)
  {
    await withFetch(
      () =>
        Response.json(
          { error: { code: status, message, details: [{ reason }] } },
          { status }
        ),
      async () =>
      {
        const chunks: ChatResponse[] = []
        await assert.rejects(
          async () =>
          {
            for await (const chunk of client.chatStream({
              model: MODEL,
              messages: [{ role: 'user', content: 'auth' }],
            }))
              chunks.push(chunk)
          },
          (err) =>
          {
            assert.ok(err instanceof RejectedKeyError)
            assert.match(err.message, shown)
            assert.equal(err.message.includes(FAKE_KEY), false)
            return true
          }
        )
        assert.deepEqual(
          chunks.map((chunk) => chunk.billingRejected),
          [true]
        )
      }
    )
  }
})

test('listModels keeps current chat models, drops non-chat and retired ids, and prices every kept id', async () =>
{
  const dropped = [
    'gemini-3-pro-image-preview',
    'gemini-3-flash-live',
    'gemini-flash-latest',
    'gemini-2.5-pro',
    'gemini-4-argon',
  ]
  const rawModels = [...CURRENT_CHAT_MODELS, ...dropped].map((id) => ({
    name: `models/${id}`,
    supportedGenerationMethods: ['generateContent'],
  }))

  const client = new GoogleClient(TEST_SETTINGS)
  const listed = await withFetch(
    () => Response.json({ models: rawModels }),
    () => client.listModels()
  )

  assert.deepEqual(
    listed.map((model) => model.name),
    CURRENT_CHAT_MODELS
  )
  for (const model of listed)
  {
    const cost = estimateRequestCost({
      model: `google/${model.name}`,
      serviceTier: 'standard',
      inputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 0,
      outputTokens: 100,
    })
    assert.ok(
      cost !== undefined && Number.isFinite(cost) && cost > 0,
      `missing price for google/${model.name}`
    )
  }
})
