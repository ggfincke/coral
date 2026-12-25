// src/ollama/errors.ts
// typed errors from the Ollama API and model identities

export type OllamaModelIdentityFailure =
  'missing' | 'ambiguous' | 'invalid_digest' | 'invalid_response'

export class OllamaApiError extends Error
{
  constructor(
    public readonly status: number,
    public readonly body: string,
    // what the user can do about it, shown after the server's text
    hint?: string
  )
  {
    const message = body
      ? `Ollama API error: ${status} ${body}`
      : `Ollama API error: ${status}`
    super(hint ? `${message}. ${hint}` : message)
    this.name = 'OllamaApiError'
  }
}

export class OllamaModelIdentityError extends Error
{
  constructor(
    public readonly kind: OllamaModelIdentityFailure,
    message: string
  )
  {
    super(message)
    this.name = 'OllamaModelIdentityError'
  }
}

export function isOllamaMissingModelError(error: unknown): boolean
{
  return (
    (error instanceof OllamaModelIdentityError && error.kind === 'missing') ||
    (error instanceof OllamaApiError && error.status === 404)
  )
}
