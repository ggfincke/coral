// integrations/image-inspector/test/limits.test.ts
// guard image admission, local requests and bounded vision answers

import { strict as assert } from 'node:assert'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { inspectImage, validateSettings } from '../inspect-image.js'

const MODEL = 'fixture:local'
const ORIGIN = 'http://127.0.0.1:12345'

function chunk(type: string, data: Buffer)
{
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4)
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

// one bit per pixel keeps the full 32 MP fixture small even before compression
function png(width: number, height: number, animated = false)
{
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 1
  const chunks = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header)]
  if (animated)
  {
    // a single APNG frame isolates the animation flag from the page count
    const animation = Buffer.alloc(8)
    animation.writeUInt32BE(1)
    const frame = Buffer.alloc(26)
    frame.writeUInt32BE(width, 4)
    frame.writeUInt32BE(height, 8)
    chunks.push(chunk('acTL', animation), chunk('fcTL', frame))
  }
  const rows = Buffer.alloc((Math.ceil(width / 8) + 1) * height)
  chunks.push(chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(chunks)
}

function answer(content = 'Black square.')
{
  return { model: MODEL, done: true, message: { content } }
}

async function fixture(t: TestContext)
{
  const root = await mkdtemp(join(tmpdir(), 'coral-image-limits-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'fixture.png')
  const settings = { root, model: MODEL, ollamaUrl: ORIGIN }
  await writeFile(path, png(2, 2))
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(answer())
  )
  function inspect(response?: Response)
  {
    if (response) request.mock.mockImplementationOnce(async () => response)
    return inspectImage({ path, question: 'What is visible?' }, settings)
  }
  return { path, inspect, request }
}

test('settings require an absolute root, local model and bare HTTP loopback origin', () =>
{
  const settings = { root: tmpdir(), model: MODEL, ollamaUrl: ORIGIN }
  for (const ollamaUrl of [
    'http://example.invalid',
    'https://127.0.0.1',
    'http://user@127.0.0.1',
    'http://:placeholder@127.0.0.1',
    `${ORIGIN}/api/chat`,
    `${ORIGIN}?query=1`,
    `${ORIGIN}#fragment`,
  ])
  {
    assert.throws(
      () => validateSettings({ ...settings, ollamaUrl }),
      /HTTP loopback origin/,
      ollamaUrl
    )
  }
  for (const override of [{ root: 'relative' }, { model: 'fixture:cloud' }])
  {
    assert.throws(
      () => validateSettings({ ...settings, ...override }),
      /absolute staging root and a local model/
    )
  }
})

test('only supported still formats reach inference, up to 32 megapixels', async (t) =>
{
  const { path, inspect, request } = await fixture(t)
  const still = sharp(png(2, 2))
  for (const image of [
    await still.jpeg().toBuffer(),
    await still.webp().toBuffer(),
    png(8_000, 4_000),
  ])
  {
    await writeFile(path, image)
    const result = await inspect()
    assert.equal(result.isError, undefined, result.content[0].text)
  }
  assert.equal(request.mock.callCount(), 3)
  const rejected = {
    gif: await still.gif().toBuffer(),
    apng: png(2, 2, true),
    webp: await sharp(Buffer.from([0, 255]), {
      raw: { width: 1, height: 2, channels: 1, pageHeight: 1 },
    })
      .webp()
      .toBuffer(),
    oversized: png(8_001, 4_000),
  }
  assert.equal((await sharp(rejected.webp).metadata()).pages, 2)
  // a decoder failure would mask a missing animation check
  await sharp(rejected.apng, { failOn: 'warning' }).png().toBuffer()
  for (const [name, image] of Object.entries(rejected))
  {
    await writeFile(path, image)
    const result = await inspect()
    assert.equal(result.isError, true, name)
    assert.match(result.content[0].text, /Invalid image/, name)
    assert.equal(request.mock.callCount(), 3, name)
  }
})

test('redirects fail the local request without retrying', async (t) =>
{
  const { inspect, request } = await fixture(t)
  request.mock.mockImplementationOnce(async () =>
  {
    throw new TypeError('redirect disallowed')
  })
  const result = await inspect()
  assert.equal(request.mock.callCount(), 1)
  assert.equal(request.mock.calls[0].arguments[1]?.redirect, 'error')
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Local Ollama request failed/)
})

test('the 128 KiB limit counts bytes across response chunks', async (t) =>
{
  const { inspect } = await fixture(t)
  const body = Buffer.from(JSON.stringify(answer('Café')))
  const padding = Buffer.alloc(128 * 1024 - body.length, 0x20)
  const exact = await inspect(new Response(Buffer.concat([body, padding])))
  assert.equal(exact.isError, undefined)
  assert.match(exact.content[0].text, /Café/)

  // one extra byte keeps the JSON valid and the decoded length at 128 KiB
  const stream = new ReadableStream({
    start(controller)
    {
      controller.enqueue(body)
      controller.enqueue(padding)
      controller.enqueue(Buffer.from(' '))
      controller.close()
    },
  })
  const oversized = await inspect(new Response(stream))
  assert.equal(oversized.isError, true)
  assert.match(oversized.content[0].text, /128 KiB limit/)
})

test('only complete text answers from the requested model are supported', async (t) =>
{
  const { inspect } = await fixture(t)
  const valid = answer()
  const rejected = {
    unfinished: { ...valid, done: false },
    wrongModel: { ...valid, model: 'different:local' },
    toolCall: {
      ...valid,
      message: {
        ...valid.message,
        tool_calls: [{ function: { name: 'read' } }],
      },
    },
    empty: answer('  '),
    nonText: { ...valid, message: { content: ['Black square.'] } },
  }
  for (const [name, payload] of Object.entries(rejected))
  {
    const result = await inspect(Response.json(payload))
    assert.equal(result.isError, true, name)
    assert.match(result.content[0].text, /unsupported image answer/, name)
  }
})

test('quoted labels survive but leading thinking and embedded image data do not', async (t) =>
{
  const { inspect } = await fixture(t)
  const quoted = 'Visible text: "<think>" and "data:image/png;base64,".'
  const allowed = await inspect(Response.json(answer(quoted)))
  assert.equal(allowed.isError, undefined)
  assert.ok(allowed.content[0].text.includes(quoted))

  for (const content of [
    ' \n<THINK>private</THINK> Black square.',
    `Black square. data:image/png;base64,${png(2, 2).toString('base64')}`,
  ])
  {
    const result = await inspect(Response.json(answer(content)))
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /unsupported image answer/)
    assert.ok(!result.content[0].text.includes(content.trim()))
  }
})

test('truncation preserves complete Unicode characters at the output boundary', async (t) =>
{
  const { inspect } = await fixture(t)
  // shift the surrogate pairs by one regardless of the temporary path length
  for (const prefix of ['', 'a'])
  {
    const payload = answer(prefix + '🌊'.repeat(4_100))
    const result = await inspect(Response.json(payload))
    assert.equal(result.isError, undefined)
    const text = result.content[0].text
    assert.ok(text.length >= 7_999 && text.length <= 8_000)
    assert.ok(text.isWellFormed())
    assert.match(text, /🌊\n\[output truncated/)
  }
})
