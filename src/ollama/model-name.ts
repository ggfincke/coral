// src/ollama/model-name.ts
// shared Ollama model-name & digest equivalence for metadata lookup

// match the shortest names returned by /api/tags while preserving custom hosts
export function modelLookupKey(model: string): string
{
  let key = model.trim().replace(/^https?:\/\//i, '')
  key = key.replace(/^registry\.ollama\.ai\/library\//i, '')
  key = key.replace(/^library\//i, '')

  if (key.lastIndexOf(':') <= key.lastIndexOf('/'))
  {
    key += ':latest'
  }

  return key.toLowerCase()
}

// 64 lowercase hex characters, however the server spelled the digest
export function normalizedArtifactDigest(digest: unknown): string | null
{
  if (typeof digest !== 'string') return null
  const match = digest.trim().match(/^(?:sha256:)?([a-f\d]{64})$/i)
  return match?.[1]?.toLowerCase() ?? null
}
