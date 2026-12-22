// src/ollama/host.ts
// host configuration and canonicalization for Ollama

export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434'

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

// canonicalize host identity and reject URL parts Coral cannot safely preserve
export function normalizeOllamaHost(host: string): string
{
  let parsed: URL
  try
  {
    parsed = new URL(host.trim())
  }
  catch
  {
    throw new Error(`Invalid Ollama host URL: ${host}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
  {
    throw new Error(
      `Invalid Ollama host protocol ${parsed.protocol || '(missing)'}; use http or https`
    )
  }

  if (parsed.username || parsed.password)
  {
    throw new Error(
      'Ollama host URLs cannot include credentials; configure an authenticated proxy without URL userinfo'
    )
  }

  if (parsed.search || parsed.hash)
  {
    throw new Error(
      'Ollama host URLs cannot include a query string or fragment'
    )
  }

  const path = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${path === '/' ? '' : path}`
}

// true when the server runs on this machine, on any port. a tunnel that ends
// on a loopback port looks the same from here
export function isLoopbackOllamaHost(host: string): boolean
{
  return LOOPBACK_HOSTNAMES.has(new URL(normalizeOllamaHost(host)).hostname)
}
