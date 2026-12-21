// tests/ollama/ollama-chat-timeouts.test.ts
// test that chat waits on a slow prompt & still ends when aborted

import { strict as assert } from 'node:assert'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { OllamaClient } from '../../src/ollama/client.js'

const REPLY =
  '{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}\n'

async function withServer(
  listener: RequestListener,
  fn: (baseUrl: string) => Promise<void>
): Promise<void>
{
  const server = createServer(listener)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  try
  {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  }
  finally
  {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  }
}

async function chat(baseUrl: string, signal?: AbortSignal): Promise<string>
{
  let text = ''
  for await (const chunk of new OllamaClient(baseUrl).chatStream(
    { model: 'fake', messages: [{ role: 'user', content: 'q' }] },
    signal
  ))
  {
    text += chunk.message.content
  }
  return text
}

test('chat turns off both idle limits & keeps the global dispatcher', async () =>
{
  const original = getGlobalDispatcher()
  const seen: unknown[] = []
  setGlobalDispatcher(
    original.compose((dispatch) => (options, handler) =>
    {
      seen.push([options.path, options.headersTimeout, options.bodyTimeout])
      return dispatch(options, handler)
    })
  )
  try
  {
    await withServer(
      (_request, response) => void response.end(REPLY),
      async (baseUrl) => assert.equal(await chat(baseUrl), 'ok')
    )
  }
  finally
  {
    setGlobalDispatcher(original)
  }
  assert.deepEqual(seen, [['/api/chat', 0, 0]])
})

test('aborting ends a chat that is still waiting for its first byte', async () =>
{
  const controller = new AbortController()
  await withServer(
    // never answers, like a runner still reading its prompt
    () => controller.abort(),
    async (baseUrl) =>
    {
      await assert.rejects(chat(baseUrl, controller.signal), {
        name: 'AbortError',
      })
    }
  )
})
