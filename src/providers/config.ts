// src/providers/config.ts
// hosted provider credentials and user-only tuning

import { MIN_NUM_CTX } from '../config/context.js'
import { loadUserConfig } from '../config/project-config.js'
import { isPlainObject, positiveInteger } from '../utils/guards.js'
import { execFileCommand } from '../utils/process.js'
import type { HostedEffort } from '../types/inference.js'
import type { HostedProvider } from './model-ref.js'

export interface HostedProviderSettings
{
  apiKey: string
  // where the key came from, named when the provider rejects it
  apiKeySource: string
  effort: HostedEffort
  // window ceiling; resent history makes it the per-turn cost cap
  maxContextTokens: number
}

const API_KEY_ENV: Record<HostedProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
}

export const DEFAULT_HOSTED_EFFORT: HostedEffort = 'high'
export const DEFAULT_HOSTED_MAX_CONTEXT_TOKENS = 200_000

export const HOSTED_EFFORTS: readonly HostedEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const EFFORTS = new Set<string>(HOSTED_EFFORTS)
// printable ASCII without whitespace; headers reject newlines and non-ASCII
const INVALID_API_KEY_CHAR = /[^\x21-\x7e]/

interface ResolvedApiKey
{
  key: string
  source: string
}

// reject keys that cannot sit in an HTTP header without quoting their text
export function assertValidApiKey(key: string, source: string): void
{
  if (INVALID_API_KEY_CHAR.test(key))
  {
    throw new Error(
      `API key from ${source} contains whitespace or invalid characters`
    )
  }
}

// environment keys take precedence; linux desktop keys use the user's keyring
async function resolveApiKey(
  provider: HostedProvider
): Promise<ResolvedApiKey | undefined>
{
  const envName = API_KEY_ENV[provider]
  const envKey = process.env[envName]?.trim()
  if (envKey)
  {
    assertValidApiKey(envKey, envName)
    return { key: envKey, source: envName }
  }
  if (process.platform !== 'linux') return undefined

  const result = await execFileCommand(
    'secret-tool',
    ['lookup', 'application', 'coral', 'provider', provider],
    { timeout: 2_000, maxBuffer: 16_384 }
  )
  const key = result.ok ? result.stdout.trim() : ''
  if (!key) return undefined
  const source = `the keyring (application coral, provider ${provider})`
  assertValidApiKey(key, source)
  return { key, source }
}

// no key is set up, so a model list skips the provider instead of failing it
export class MissingKeyError extends Error
{}

// read ~/.coral.json providers.<name>; a malformed section reads as empty
function providerSection(provider: HostedProvider): Record<string, unknown>
{
  const providers = loadUserConfig().providers
  const raw = isPlainObject(providers) ? providers[provider] : undefined
  return isPlainObject(raw) ? raw : {}
}

// the effort a provider uses when a session sets no override
export function configuredHostedEffort(provider: HostedProvider): HostedEffort
{
  const { effort } = providerSection(provider)
  const normalized =
    typeof effort === 'string' ? effort.trim().toLowerCase() : ''
  return EFFORTS.has(normalized)
    ? (normalized as HostedEffort)
    : DEFAULT_HOSTED_EFFORT
}

// malformed provider fields fall back to defaults
export async function resolveHostedSettings(
  provider: HostedProvider
): Promise<HostedProviderSettings>
{
  const credential = await resolveApiKey(provider)
  if (!credential)
  {
    const detail =
      process.platform === 'linux'
        ? `${API_KEY_ENV[provider]} is not set and no keyring credential was found`
        : `${API_KEY_ENV[provider]} is not set`
    throw new MissingKeyError(`${detail} for ${provider}/ models`)
  }

  const section = providerSection(provider)
  const effort = configuredHostedEffort(provider)
  // a ceiling below the minimum window would leave too little room to work
  const maxContextTokens = Math.max(
    MIN_NUM_CTX,
    positiveInteger(section.maxContextTokens) ??
      DEFAULT_HOSTED_MAX_CONTEXT_TOKENS
  )

  return {
    apiKey: credential.key,
    apiKeySource: credential.source,
    effort,
    maxContextTokens,
  }
}
