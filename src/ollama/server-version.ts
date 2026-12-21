// src/ollama/server-version.ts
// read the Ollama server version a context measurement depends on

import { isPlainObject } from '../utils/guards.js'
import { normalizeOllamaHost } from './host.js'

// a stuck server must not hold up context resolution
const VERSION_TIMEOUT_MS = 2_000

// undefined when the server is down, slow, or answers something else; only the
// caller's own cancellation throws
export async function readOllamaVersion(
  host: string,
  signal?: AbortSignal
): Promise<string | undefined>
{
  const timeout = AbortSignal.timeout(VERSION_TIMEOUT_MS)
  try
  {
    const res = await fetch(`${normalizeOllamaHost(host)}/api/version`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!res.ok) return undefined
    const data: unknown = await res.json()
    return isPlainObject(data) && typeof data.version === 'string'
      ? data.version || undefined
      : undefined
  }
  catch (err)
  {
    if (signal?.aborted) throw err
    return undefined
  }
}
