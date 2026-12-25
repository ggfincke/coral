// scripts/swe-bench-live/relay.mjs
// give a container w/o a network a way to Ollama, limited to one model on the host side

import { once } from 'node:events'
import { rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { json } from 'node:stream/consumers'

// far above a full window & shared by every open request, so a container cannot
// fill the host's memory
const MAX_HELD_BYTES = 64 * 1024 * 1024
let heldBytes = 0
// everything Coral needs for a headless run
const LIST_PATH = '/api/tags'
const MODEL_PATHS = new Set(['/api/show', '/api/chat'])

// an address is either a socket path or host:port
function address(text)
{
  if (text.startsWith('/')) return { path: text }
  const [host, port] = text.split(':')
  return { host, port: Number(port) }
}

// inside the container there is nothing to protect, so forward plain bytes
function pipeServer(target)
{
  return net.createServer({ allowHalfOpen: true }, (client) =>
  {
    const server = net.connect({ ...target, allowHalfOpen: true })
    client.pipe(server)
    server.pipe(client)
    for (const [socket, other] of [
      [client, server],
      [server, client],
    ])
    {
      socket.on('error', () => other.destroy())
      socket.on('close', () => other.destroy())
    }
  })
}

function answer(res, status, value)
{
  res.writeHead(status, {
    'content-type': 'application/json',
    connection: 'close',
  })
  res.end(JSON.stringify(value))
}

function refuse(res, status, error)
{
  answer(res, status, { error })
}

// return the whole body, or undefined when open requests hold too much
async function readBody(req, res)
{
  let chunks = []
  let bytes = 0
  let fits = true
  // forwarding keeps the body, so it counts until the reply is over
  res.on('close', () =>
  {
    heldBytes -= bytes
  })
  for await (const chunk of req)
  {
    fits &&= heldBytes + chunk.length <= MAX_HELD_BYTES
    if (!fits)
    {
      // read on w/o keeping anything, so the client gets to see the refusal
      chunks = []
      continue
    }
    bytes += chunk.length
    heldBytes += chunk.length
    chunks.push(chunk)
  }
  return fits ? Buffer.concat(chunks) : undefined
}

// return the body to send, or undefined when it may name another model
function checkedBody(raw, model)
{
  let body
  try
  {
    body = JSON.parse(raw.toString('utf8'))
  }
  catch
  {
    return undefined
  }
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    body.model !== model
  )
    return undefined
  // Ollama ignores the case of a key & also takes the model from `name`
  const names = Object.keys(body).filter((key) =>
    ['model', 'name'].includes(key.toLowerCase())
  )
  // written anew, so Ollama cannot read the bytes in another way
  return names.length === 1 ? Buffer.from(JSON.stringify(body)) : undefined
}

function forward(req, res, target, body)
{
  const endpoint = target.path ? { socketPath: target.path } : target
  const upstream = http.request(
    {
      ...endpoint,
      method: req.method,
      path: req.url,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
      },
    },
    (reply) =>
    {
      res.writeHead(reply.statusCode ?? 502, {
        'content-type': reply.headers['content-type'] ?? 'application/json',
        connection: 'close',
      })
      reply.pipe(res)
      // a reply cut short must fail in Coral at once instead of hanging
      reply.on('close', () =>
      {
        if (!reply.complete) res.destroy()
      })
      reply.on('error', () => res.destroy())
    }
  )
  upstream.setTimeout(0)
  upstream.on('error', () =>
  {
    if (res.headersSent) res.destroy()
    else refuse(res, 502, 'the relay cannot reach Ollama')
  })
  // Ollama stops generating when its client leaves
  res.on('close', () => upstream.destroy())
  res.on('error', () => upstream.destroy())
  upstream.end(body)
}

// list only the allowed model, or Coral offers tools that need another one
async function listModel(res, target, model)
{
  const endpoint = target.path ? { socketPath: target.path } : target
  const request = http.get({ ...endpoint, path: LIST_PATH, agent: false })
  request.on('error', () => undefined)
  res.on('close', () => request.destroy())
  try
  {
    const [reply] = await once(request, 'response')
    const { models } = await json(reply)
    answer(res, 200, { models: models.filter((m) => m.name === model) })
  }
  catch
  {
    refuse(res, 502, 'the relay cannot reach Ollama')
  }
}

async function handle(req, res, target, model)
{
  if (req.method === 'GET' && req.url === LIST_PATH)
  {
    await listModel(res, target, model)
    return
  }
  if (req.method !== 'POST' || !MODEL_PATHS.has(req.url))
  {
    req.resume()
    refuse(res, 403, 'the pilot does not allow this call')
    return
  }
  const raw = await readBody(req, res)
  if (!raw)
  {
    refuse(res, 413, 'the request is too large')
    return
  }
  const body = checkedBody(raw, model)
  if (body) forward(req, res, target, body)
  else refuse(res, 403, `the pilot only allows ${model}`)
}

function filterServer(target, model)
{
  // a long prompt can take far longer than Node's own request limits
  const limits = { requestTimeout: 0, headersTimeout: 0 }
  return http.createServer(limits, (req, res) =>
  {
    handle(req, res, target, model).catch(() => res.destroy())
  })
}

const [from, to, model] = process.argv.slice(2)
if (from.startsWith('/')) rmSync(from, { force: true })

const server = model
  ? filterServer(address(to), model)
  : pipeServer(address(to))
server.listen(address(from), () => console.log(`relaying ${from} to ${to}`))
