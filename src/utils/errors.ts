// src/utils/errors.ts
// shared unknown-error normalization helpers

// normalize unknown thrown values into an Error
export function toError(err: unknown): Error
{
  return err instanceof Error ? err : new Error(String(err))
}

// convert unknown thrown values into a readable message
export function toErrorMessage(err: unknown): string
{
  return toError(err).message
}

// Coral's --host can differ from the Ollama CLI's default. keep shell syntax
// from a configured or server-supplied model name out of the suggested command
export function ollamaCommandHint(
  action: 'pull' | 'stop',
  model: string,
  host?: string
): string
{
  const name = /^\w[\w.:/-]*$/.test(model) ? model : '<model>'
  const target = host ? `\`${host}\`` : "Coral's Ollama URL (--host)"
  return `\`ollama ${action} ${name}\` with OLLAMA_HOST set to ${target}`
}
