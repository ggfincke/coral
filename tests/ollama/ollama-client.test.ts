// tests/ollama/ollama-client.test.ts
// test Ollama keep-alive & think behavior

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { estimateKvBytesPerToken } from '../../src/config/context.js'
import { OllamaClient } from '../../src/ollama/client.js'
import { normalizeOllamaHost } from '../../src/ollama/host.js'
import type { ChatRequest } from '../../src/types/inference.js'
import { parseFetchJsonBody, withFetch } from '../helpers/fetch.js'

function buildNdjsonResponse(lines: unknown[]): Response
{
  return new Response(
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    }
  )
}

test('chatStream requires valid completion records and preserves stream diagnostics', async (t) =>
{
  const partial = {
    message: { role: 'assistant', content: 'partial' },
    done: false,
  }
  for (const [name, body, expected] of [
    ['partial EOF', JSON.stringify(partial), /ended before completion/],
    ['stream error', '{"error":"runner stopped"}', /runner stopped/],
    [
      'invalid message',
      '{"message":null,"done":true}',
      /Invalid Ollama chat stream message/,
    ],
  ] as const)
  {
    await t.test(name, async () =>
    {
      await withFetch(
        async () => new Response(body),
        async () =>
        {
          const client = new OllamaClient()
          await assert.rejects(async () =>
          {
            for await (const _chunk of client.chatStream({
              model: 'fake',
              messages: [],
            }))
            {
              void _chunk
            }
          }, expected)
        }
      )
    })
  }

  await t.test(
    'final record without a newline and terminal-only metadata',
    async () =>
    {
      await withFetch(
        async () =>
          new Response(
            `${JSON.stringify(partial)}\n{"done":true,"done_reason":"length","eval_count":3}`
          ),
        async () =>
        {
          const chunks = []
          for await (const chunk of new OllamaClient().chatStream({
            model: 'fake',
            messages: [],
          }))
          {
            chunks.push(chunk)
          }
          assert.deepEqual(chunks, [
            partial,
            {
              message: { role: 'assistant', content: '' },
              done: true,
              done_reason: 'length',
              eval_count: 3,
            },
          ])
        }
      )
    }
  )

  await t.test(
    'completion stops buffered records and cleanup preserves its outcome',
    async () =>
    {
      let cancelled = false
      const body = new ReadableStream({
        start(controller)
        {
          controller.enqueue(
            new TextEncoder().encode('{"done":true}\n{"error":"too late"}\n')
          )
        },
        cancel()
        {
          cancelled = true
          throw new Error('cleanup failed')
        },
      })
      await withFetch(
        async () => new Response(body),
        async () =>
        {
          const chunks = []
          for await (const chunk of new OllamaClient().chatStream({
            model: 'fake',
            messages: [],
          }))
          {
            chunks.push(chunk)
          }
          assert.equal(chunks.length, 1)
          assert.equal(chunks[0]?.done, true)
          assert.equal(cancelled, true)
        }
      )
    }
  )
})

test('normalizeOllamaHost canonicalizes identity and rejects unsafe URL parts', () =>
{
  assert.equal(
    normalizeOllamaHost('HTTP://OLLAMA.TEST:80/proxy///'),
    'http://ollama.test/proxy'
  )
  assert.equal(
    normalizeOllamaHost('https://ollama.test:443/'),
    'https://ollama.test'
  )
  assert.throws(
    () => normalizeOllamaHost('ftp://ollama.test'),
    /use http or https/
  )
  assert.throws(
    () => normalizeOllamaHost('http://user:secret@ollama.test'),
    /cannot include credentials/
  )
  assert.throws(
    () => normalizeOllamaHost('http://ollama.test?tenant=a'),
    /query string or fragment/
  )
})

test('chatStream defaults keep_alive to 10m', async () =>
{
  const requests: unknown[] = []

  await withFetch(
    async (_input, init) =>
    {
      requests.push(parseFetchJsonBody(init))

      return buildNdjsonResponse([
        {
          message: {
            role: 'assistant',
            content: 'done',
          },
          done: true,
        },
      ])
    },
    async () =>
    {
      const client = new OllamaClient('http://localhost:11434')
      const chunks = []

      for await (const chunk of client.chatStream({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hello' }],
      }))
      {
        chunks.push(chunk)
      }

      assert.equal(chunks.length, 1)
      assert.deepEqual(requests, [
        {
          model: 'fake-model',
          messages: [{ role: 'user', content: 'hello' }],
          keep_alive: '10m',
          stream: true,
        },
      ])
    }
  )
})

test('chatStream allowlists request, message, tool, & tool-call wire fields', async () =>
{
  let requestBody: Record<string, unknown> | undefined

  await withFetch(
    async (_input, init) =>
    {
      requestBody = parseFetchJsonBody(init)
      return buildNdjsonResponse([
        { message: { role: 'assistant', content: 'done' }, done: true },
      ])
    },
    async () =>
    {
      const client = new OllamaClient('http://localhost:11434')
      const internalRequest = {
        model: 'fake-model',
        messages: [
          {
            role: 'user',
            content: 'captured model content',
            displayContent: 'clean transcript content',
            requestedAttachments: ['secret.txt'],
          },
          {
            role: 'assistant',
            content: '',
            thinking: 'inspect first',
            rogueMessageField: 'must not cross',
            tool_calls: [
              {
                type: 'function',
                rogueCallField: 'must not cross',
                function: {
                  index: 0,
                  name: 'inspect_fixture',
                  arguments: { path: 'fixture.txt' },
                  rogueFunctionField: 'must not cross',
                },
              },
            ],
          },
          {
            role: 'tool',
            content: 'fixture result',
            tool_name: 'inspect_fixture',
            rogueToolMessageField: 'must not cross',
          },
        ],
        tools: [
          {
            type: 'function',
            rogueToolField: 'must not cross',
            function: {
              name: 'inspect_fixture',
              description: 'inspect one fixture',
              parameters: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path'],
              },
              rogueToolFunctionField: 'must not cross',
            },
          },
        ],
        think: 'low',
        num_ctx: 8_192,
        num_predict: 1_024,
        rogueRequestField: 'must not cross',
      } as unknown as ChatRequest

      for await (const _chunk of client.chatStream(internalRequest))
      {
        void _chunk
      }
    }
  )

  assert.deepEqual(requestBody, {
    model: 'fake-model',
    messages: [
      { role: 'user', content: 'captured model content' },
      {
        role: 'assistant',
        content: '',
        thinking: 'inspect first',
        tool_calls: [
          {
            type: 'function',
            function: {
              index: 0,
              name: 'inspect_fixture',
              arguments: { path: 'fixture.txt' },
            },
          },
        ],
      },
      {
        role: 'tool',
        content: 'fixture result',
        tool_name: 'inspect_fixture',
      },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'inspect_fixture',
          description: 'inspect one fixture',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
    ],
    think: 'low',
    keep_alive: '10m',
    stream: true,
    options: { num_ctx: 8_192, num_predict: 1_024 },
  })
})

test('chatStream nests num_ctx and num_predict under options', async () =>
{
  const requests: Record<string, unknown>[] = []

  await withFetch(
    async (_input, init) =>
    {
      requests.push(parseFetchJsonBody(init))

      return buildNdjsonResponse([
        { message: { role: 'assistant', content: 'done' }, done: true },
      ])
    },
    async () =>
    {
      const client = new OllamaClient('http://localhost:11434')

      for await (const _chunk of client.chatStream({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hello' }],
        num_ctx: 32_768,
        num_predict: 16_384,
      }))
      {
        void _chunk
      }

      assert.deepEqual(requests[0]!.options, {
        num_ctx: 32_768,
        num_predict: 16_384,
      })
      assert.equal('num_ctx' in requests[0]!, false)
      assert.equal('num_predict' in requests[0]!, false)
    }
  )
})

test('chatStream sends think when requested', async () =>
{
  const requests: unknown[] = []

  await withFetch(
    async (_input, init) =>
    {
      requests.push(parseFetchJsonBody(init))

      return buildNdjsonResponse([
        {
          message: {
            role: 'assistant',
            thinking: 'inspect',
            content: 'done',
          },
          done: true,
        },
      ])
    },
    async () =>
    {
      const client = new OllamaClient('http://localhost:11434')

      for await (const chunk of client.chatStream({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hello' }],
        think: true,
      }))
      {
        void chunk
      }

      assert.deepEqual(requests, [
        {
          model: 'fake-model',
          messages: [{ role: 'user', content: 'hello' }],
          think: true,
          keep_alive: '10m',
          stream: true,
        },
      ])
    }
  )
})

test('explicit false reaches Ollama and unsupported fallback is cached per model', async () =>
{
  const requests: unknown[] = []

  await withFetch(
    async (_input, init) =>
    {
      const body = parseFetchJsonBody<{
        model?: string
        think?: boolean
      }>(init)
      requests.push(body)

      if (body.model === 'model-a' && body.think === false)
      {
        return new Response('json: unknown field "think"', { status: 400 })
      }

      return buildNdjsonResponse([
        {
          message: {
            role: 'assistant',
            content: 'done',
          },
          done: true,
        },
      ])
    },
    async () =>
    {
      const client = new OllamaClient('http://localhost:11434')

      for await (const chunk of client.chatStream({
        model: 'model-a',
        messages: [{ role: 'user', content: 'hello' }],
        think: false,
      }))
      {
        void chunk
      }

      // omit think after model-a has established memory state
      for await (const chunk of client.chatStream({
        model: 'model-a',
        messages: [{ role: 'user', content: 'hello again' }],
        think: false,
      }))
      {
        void chunk
      }

      for await (const chunk of client.chatStream({
        model: 'model-b',
        messages: [{ role: 'user', content: 'hello again' }],
        think: false,
      }))
      {
        void chunk
      }

      assert.deepEqual(requests, [
        {
          model: 'model-a',
          messages: [{ role: 'user', content: 'hello' }],
          think: false,
          keep_alive: '10m',
          stream: true,
        },
        {
          model: 'model-a',
          messages: [{ role: 'user', content: 'hello' }],
          keep_alive: '10m',
          stream: true,
        },
        {
          model: 'model-a',
          messages: [{ role: 'user', content: 'hello again' }],
          keep_alive: '10m',
          stream: true,
        },
        {
          model: 'model-b',
          messages: [{ role: 'user', content: 'hello again' }],
          think: false,
          keep_alive: '10m',
          stream: true,
        },
      ])
    }
  )
})

test('evictModel explicitly sends host-global keep_alive 0', async () =>
{
  const requests: unknown[] = []

  await withFetch(
    async (_input, init) =>
    {
      requests.push(parseFetchJsonBody(init))
      return new Response(null, { status: 200 })
    },
    async () =>
    {
      const client = new OllamaClient('http://localhost:11434')
      client.startKeepAlive('fake-model')

      await client.evictModel()

      assert.deepEqual(requests, [
        {
          model: 'fake-model',
          messages: [],
          keep_alive: 0,
          stream: false,
          options: { num_predict: 0 },
        },
      ])
    }
  )
})

test('embed posts batched input to Ollama embed endpoint', async () =>
{
  const requests: { url: string; body: unknown }[] = []

  await withFetch(
    async (input, init) =>
    {
      requests.push({
        url: String(input),
        body: parseFetchJsonBody(init),
      })

      return new Response(
        JSON.stringify({
          embeddings: [
            [1, 0],
            [0, 1],
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    },
    async () =>
    {
      const client = new OllamaClient('http://ollama.test')
      const embeddings = await client.embed('nomic-embed-text', [
        'auth flow',
        'render button',
      ])

      assert.deepEqual(embeddings, [
        [1, 0],
        [0, 1],
      ])
      assert.deepEqual(requests, [
        {
          url: 'http://ollama.test/api/embed',
          body: {
            model: 'nomic-embed-text',
            input: ['auth flow', 'render button'],
            keep_alive: '10m',
          },
        },
      ])
    }
  )
})

test('metadata requests pass the abort signal to fetch', async () =>
{
  const controller = new AbortController()
  const seenSignals: Array<AbortSignal | null | undefined> = []

  await withFetch(
    async (input, init) =>
    {
      seenSignals.push(init?.signal)
      const url = String(input)
      if (url.endsWith('/api/show'))
      {
        return new Response(
          JSON.stringify({
            model_info: {
              'general.architecture': 'gemma',
              'gemma.context_length': 8192,
            },
          }),
          { headers: { 'Content-Type': 'application/json' } }
        )
      }

      return new Response(JSON.stringify({ models: [] }), {
        headers: { 'Content-Type': 'application/json' },
      })
    },
    async () =>
    {
      const client = new OllamaClient('http://ollama.test')

      await client.showModel('fake-model', controller.signal)
      await client.listModels(controller.signal)

      assert.deepEqual(seenSignals, [controller.signal, controller.signal])
    }
  )
})

test('showModel sizes the KV cache from hybrid and per-layer attention metadata', async () =>
{
  for (const [fields, bytes] of [
    [
      {
        'qwen.block_count': 64,
        'qwen.full_attention_interval': 4,
        'qwen.attention.head_count_kv': 8,
        'qwen.attention.key_length': 128,
        'qwen.attention.value_length': 128,
      },
      16 * 8 * 256 * 2,
    ],
    [
      {
        'qwen.block_count': 4,
        'qwen.attention.head_count_kv': [0, 8, 0, 8],
        'qwen.attention.head_count': [0, 32, 0, 32],
        'qwen.embedding_length': 4096,
      },
      16 * 256 * 2,
    ],
  ] as const)
  {
    await withFetch(
      () =>
        Response.json({
          model_info: {
            'general.architecture': 'qwen',
            'clip.context_length': 77,
            'qwen.context_length': 131_072,
            ...fields,
          },
        }),
      async () =>
      {
        const info = await new OllamaClient('http://ollama.test').showModel(
          'qwen'
        )
        assert.equal(info.contextLength, 131_072)
        assert.equal(estimateKvBytesPerToken(info), bytes)
      }
    )
  }
})

test('showModel sizes the system RAM table only for its confirmed architecture', async () =>
{
  const bodies: { model?: string; verbose?: boolean }[] = []
  await withFetch(
    async (_input, init) =>
    {
      const body = parseFetchJsonBody<{ model: string; verbose?: boolean }>(
        init
      )
      bodies.push(body)
      return new Response(
        JSON.stringify({
          model_info: {
            'general.architecture': body.model,
            [`${body.model}.context_length`]: 8_192,
            [`${body.model}.embedding_length_per_layer_input`]: 128,
          },
          ...(body.verbose
            ? {
                tensors: [
                  { name: 'output.weight', type: 'Q4_K', shape: [2_048, 10] },
                  {
                    name: 'per_layer_token_embd.weight',
                    type: 'IQ4_NL',
                    shape: [128, 160_003_584],
                  },
                ],
              }
            : {}),
        })
      )
    },
    async () =>
    {
      const client = new OllamaClient('http://ollama.test')
      const confirmed = await client.showModel('qwen4exp')
      const other = await client.showModel('gemma3n')
      assert.equal(confirmed.cpuWeightBytes, 11_520_258_048)
      assert.equal(other.cpuWeightBytes, undefined)
      assert.deepEqual(bodies, [
        { model: 'qwen4exp' },
        { model: 'qwen4exp', verbose: true },
        { model: 'gemma3n' },
      ])
    }
  )
})

test('resolveModelArtifact uses the exact /api/tags manifest digest', async () =>
{
  await withFetch(
    async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: 'nomic-embed-text:latest',
              model: 'nomic-embed-text:latest',
              size: 1,
              modified_at: '',
              digest: 'A'.repeat(64),
            },
          ],
        }),
        { headers: { 'Content-Type': 'application/json' } }
      ),
    async () =>
    {
      const client = new OllamaClient('HTTP://OLLAMA.TEST:80/')
      assert.deepEqual(await client.resolveModelArtifact('nomic-embed-text'), {
        model: 'nomic-embed-text:latest',
        digest: 'a'.repeat(64),
      })
    }
  )
})

test('resolveModelArtifact rejects missing, malformed, and ambiguous identities', async () =>
{
  const responses = [
    { models: [] },
    {
      models: [
        {
          name: 'embed:latest',
          model: 'embed:latest',
          digest: 'mutable-tag',
        },
      ],
    },
    {
      models: [
        {
          name: 'embed:latest',
          model: 'embed:latest',
          digest: 'a'.repeat(64),
        },
        {
          name: 'EMBED:latest',
          model: 'EMBED:latest',
          digest: 'b'.repeat(64),
        },
      ],
    },
  ]
  let responseIndex = 0

  await withFetch(
    async () =>
      new Response(JSON.stringify(responses[responseIndex++]!), {
        headers: { 'Content-Type': 'application/json' },
      }),
    async () =>
    {
      const client = new OllamaClient('http://ollama.test')
      await assert.rejects(
        () => client.resolveModelArtifact('embed'),
        /is not listed/
      )
      await assert.rejects(
        () => client.resolveModelArtifact('embed'),
        /no valid immutable SHA-256 digest/
      )
      await assert.rejects(
        () => client.resolveModelArtifact('embed'),
        /matches multiple/
      )
    }
  )
})

test('embed translates fetch failures with host context', async () =>
{
  await withFetch(
    async () =>
    {
      throw new Error('socket closed')
    },
    async () =>
    {
      const client = new OllamaClient('http://ollama.test')

      await assert.rejects(
        () => client.embed('nomic-embed-text', ['auth flow']),
        /Cannot reach Ollama at http:\/\/ollama\.test: socket closed/
      )
    }
  )
})

test('embed preserves Ollama API error text', async () =>
{
  await withFetch(
    async () =>
    {
      return new Response('pull model first', { status: 404 })
    },
    async () =>
    {
      const client = new OllamaClient('http://ollama.test')

      await assert.rejects(
        () => client.embed('nomic-embed-text', ['auth flow']),
        /Ollama API error: 404 pull model first/
      )
    }
  )
})

test('embed rejects invalid response shapes', async () =>
{
  const cases: Array<{
    body: unknown
    inputs: string[]
    pattern: RegExp
  }> = [
    {
      body: {},
      inputs: ['auth flow'],
      pattern: /did not include embeddings/,
    },
    {
      body: { embeddings: [[1, 0]] },
      inputs: ['auth flow', 'render button'],
      pattern: /count mismatch: expected 2, got 1/,
    },
    {
      body: { embeddings: [['bad']] },
      inputs: ['auth flow'],
      pattern: /invalid embedding/,
    },
    {
      body: { embeddings: [[]] },
      inputs: ['auth flow'],
      pattern: /invalid embedding/,
    },
  ]

  for (const { body, inputs, pattern } of cases)
  {
    await withFetch(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      async () =>
      {
        const client = new OllamaClient('http://ollama.test')
        await assert.rejects(
          () => client.embed('nomic-embed-text', inputs),
          pattern
        )
      }
    )
  }
})

test('think fallback scopes a split streaming rejection to the value and live digest', async () =>
{
  const client = new OllamaClient('http://localhost:11434', '3h')
  const sent: Array<ChatRequest['think']> = []
  let digest = 'v1'
  const done = { message: { role: 'assistant', content: 'ok' }, done: true }
  await withFetch(
    async (input, init) =>
    {
      if (String(input).endsWith('/api/tags'))
        return Response.json({ models: [{ name: 'local:latest', digest }] })
      const body = parseFetchJsonBody<ChatRequest>(init)
      sent.push(body.think)
      assert.equal(body.keep_alive, body.think === 'low' ? 0 : '3h')
      if (body.think === 'low')
        return new Response('json: unknown field "shift"', { status: 400 })
      if (body.think === 'medium')
        return buildNdjsonResponse([
          { ...done, done: false },
          { error: 'invalid thinking level' },
        ])
      if (body.think === 'xhigh' && digest === 'v1')
        return new Response(
          new ReadableStream({
            start(controller)
            {
              for (const chunk of [
                '\n{"err',
                'or":"unsupported thinking level xhigh"}\n',
              ])
                controller.enqueue(Buffer.from(chunk))
              controller.close()
            },
          })
        )
      return buildNdjsonResponse([done])
    },
    async () =>
    {
      const run = async (think: ChatRequest['think']) =>
      {
        const chunks = []
        for await (const chunk of client.chatStream({
          model: 'local',
          messages: [],
          think,
          ...(think === 'low' ? { keep_alive: 0 } : {}),
        }))
          chunks.push(chunk)
        return chunks
      }
      await client.listModels()
      assert.ok((await run('xhigh'))[0]!.thinkingOmitted)
      assert.ok((await run('xhigh'))[0]!.thinkingOmitted)
      await run('high')
      await assert.rejects(run('low'), /shift/)
      await assert.rejects(run('medium'), /invalid thinking level/)
      digest = 'v2'
      await client.listModels()
      assert.equal((await run('xhigh'))[0]!.thinkingOmitted, undefined)
      assert.deepEqual(sent, [
        'xhigh',
        undefined,
        undefined,
        'high',
        'low',
        'medium',
        'xhigh',
      ])
    }
  )
})
