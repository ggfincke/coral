// src/ollama/model-name.ts
// shared Ollama model-name & digest equivalence for metadata lookup

export interface ModelNameCandidate
{
  readonly name?: unknown
  readonly model?: unknown
}

// match the shortest names returned by /api/tags while preserving custom hosts
export function modelLookupKey(model: string): string
{
  let key = model.trim().replace(/^https?:\/\//i, '')
  key = key.replace(/^registry\.ollama\.ai\//i, '')
  key = key.replace(/^library\//i, '')

  if (key.lastIndexOf(':') <= key.lastIndexOf('/'))
  {
    key += ':latest'
  }

  return key.toLowerCase()
}

// match a /api/tags or /api/ps entry against a requested model name by lookup key
export function matchesModelName(
  candidate: ModelNameCandidate | null | undefined,
  requested: string
): boolean
{
  if (!candidate || typeof candidate !== 'object') return false
  const key = modelLookupKey(requested)
  for (const raw of [candidate.name, candidate.model])
  {
    if (
      typeof raw === 'string' &&
      raw.length > 0 &&
      modelLookupKey(raw) === key
    )
    {
      return true
    }
  }
  return false
}

// 64 lowercase hex characters, however the server spelled the digest
export function normalizedArtifactDigest(digest: unknown): string | null
{
  if (typeof digest !== 'string') return null
  const match = digest.trim().match(/^(?:sha256:)?([a-f\d]{64})$/i)
  return match?.[1]?.toLowerCase() ?? null
}
