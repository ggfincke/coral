// scripts/swe-bench-live/relay.mjs
// forward one local socket to another, so a container w/o a network reaches Ollama

import { rmSync } from 'node:fs'
import net from 'node:net'

// an address is either a socket path or host:port
function address(text)
{
  if (text.startsWith('/')) return { path: text }
  const [host, port] = text.split(':')
  return { host, port: Number(port) }
}

const [from, to] = process.argv.slice(2)
if (from.startsWith('/')) rmSync(from, { force: true })

net
  .createServer({ allowHalfOpen: true }, (client) =>
  {
    const server = net.connect({ ...address(to), allowHalfOpen: true })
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
  .listen(address(from), () => console.log(`relaying ${from} to ${to}`))
