// src/providers/config.ts
// hosted provider credentials and user-only tuning

import { MIN_NUM_CTX } from '../config/context.js'
import { loadUserConfig } from '../config/project-config.js'
import { isPlainObject, positiveInteger } from '../utils/guards.js'
import { execFileCommand } from '../utils/process.js'
import type { HostedEffort } from '../types/inference.js'
import { parseModelRef, type HostedProvider } from './model-ref.js'

export interface HostedProviderSettings
{
  apiKey: string
  // where the key came from, named when the provider rejects it
  apiKeySource: string
  effort: HostedEffort
  // window ceiling; resent history makes it the per-turn cost cap
  maxContextTokens: number
}

export const API_KEY_ENV: Record<HostedProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GEMINI_API_KEY',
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
// OpenAI documents reasoning settings for its reasoning models only, not these;
// its model list reports no capabilities, so other names stay unknown
const NON_REASONING_OPENAI =
  /^gpt-4(?:o(?:-mini)?|\.1(?:-(?:mini|nano))?)(?:-\d{4}-\d{2}-\d{2})?$/
// Gemini models never accept max; only these three accept xhigh
const GOOGLE_XHIGH_MODELS = new Set([
  'gemini-4-neon',
  'gemini-helium',
  'gemini-4-hydrogen',
])
const GOOGLE_EFFORTS: readonly HostedEffort[] = ['low', 'medium', 'high']
const GOOGLE_XHIGH_EFFORTS: readonly HostedEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
]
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

// levels one model takes: what its provider reported, provider-known limits,
// & every level when nothing is known
export function hostedEffortLevels(
  provider: HostedProvider,
  name: string,
  reported?: readonly HostedEffort[]
): readonly HostedEffort[]
{
  if (reported) return reported
  if (provider === 'google')
  {
    if (name.startsWith('gemini-2.')) return []
    return GOOGLE_XHIGH_MODELS.has(name) ? GOOGLE_XHIGH_EFFORTS : GOOGLE_EFFORTS
  }
  return provider === 'openai' && NON_REASONING_OPENAI.test(name)
    ? []
    : HOSTED_EFFORTS
}

// the highest supported level that does not exceed the requested one; undefined
// means send no effort, which leaves the depth to the provider's default
export function supportedEffort(
  requested: HostedEffort,
  levels: readonly HostedEffort[]
): HostedEffort | undefined
{
  const ceiling = HOSTED_EFFORTS.indexOf(requested)
  return HOSTED_EFFORTS.findLast(
    (level, index) => index <= ceiling && levels.includes(level)
  )
}

export interface HostedEffortChoices
{
  // absent when the model takes nothing as low as the configured level
  default?: HostedEffort
  levels: readonly HostedEffort[]
}

// what a picker may offer for a model ref; undefined when it takes no effort
export function hostedEffortChoices(
  model: string,
  reported?: readonly HostedEffort[]
): HostedEffortChoices | undefined
{
  const { provider, name } = parseModelRef(model)
  if (provider === 'ollama') return undefined
  const levels = hostedEffortLevels(provider, name, reported)
  if (levels.length === 0) return undefined
  const effort = supportedEffort(configuredHostedEffort(provider), levels)
  return { ...(effort ? { default: effort } : {}), levels }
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
