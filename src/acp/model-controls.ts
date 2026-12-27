// src/acp/model-controls.ts
// apply settings and model selection together so a rejected change is reversible

import type {
  SessionConfigOption,
  SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk/unstable'
import type { Agent } from '../agent/agent.js'
import { CONTEXT_PROFILES } from '../config/calibration.js'
import { OLLAMA_THINKING_LEVELS } from '../ollama/metadata.js'
import { HOSTED_EFFORTS } from '../providers/config.js'
import { parseModelRef } from '../providers/model-ref.js'
import { isPlainObject } from '../utils/guards.js'
import { invalidAcpParams } from './errors.js'

type Controls = ReturnType<Agent['getModelControls']>
export const SETTINGS_KEY = 'coral.dev/settings'
const THINKING = 'coral.thinking'
const PROFILE = 'coral.contextProfile'

function choiceName(key: string): string
{
  if (key === 'true') return 'On'
  if (key === 'false') return 'Off'
  if (key === 'xhigh') return 'Extra High'
  return key.charAt(0).toUpperCase() + key.slice(1)
}

export function controlOptions(
  controls?: Controls,
  thinkingEnabled = true
): SessionConfigOption[]
{
  if (!controls) return []
  const options: SessionConfigOption[] = []
  function add(
    id: string,
    name: string,
    value: unknown,
    choices: readonly string[]
  )
  {
    if (choices.length === 0) return
    const raw = value === undefined ? 'auto' : String(value)
    const currentValue =
      raw === 'auto' || choices.includes(raw)
        ? raw
        : id === PROFILE && choices.includes('default')
          ? 'default'
          : 'auto'
    options.push({
      id,
      name,
      type: 'select',
      currentValue,
      options: ['auto', ...choices].map((key) => ({
        value: key,
        name: choiceName(key),
      })),
    })
  }
  if (thinkingEnabled)
    add(THINKING, 'Thinking', controls.thinking, controls.thinkingChoices)
  add(
    PROFILE,
    'Context profile',
    controls.contextProfile,
    controls.profileChoices.length > 1 ? controls.profileChoices : []
  )
  return options
}

export function isControl(id: string): boolean
{
  return id === THINKING || id === PROFILE
}

function optionalChoice<T extends string>(
  value: unknown,
  choices: readonly T[]
): T | undefined
{
  if (value === undefined || value === 'auto') return undefined
  const choice = choices.find((candidate) => candidate === value)
  if (!choice) throw invalidAcpParams('Unsupported Coral model setting')
  return choice
}

export function readControlChange(
  request: SetSessionConfigOptionRequest,
  model: string,
  current?: Controls,
  thinkingEnabled = true
)
{
  const bundled = request._meta?.[SETTINGS_KEY]
  if (
    bundled !== undefined &&
    (!isPlainObject(bundled) || request.configId !== 'model')
  )
    throw invalidAcpParams('Invalid settings for the selected model')
  const values = isPlainObject(bundled) ? bundled : {}
  const individual = isControl(request.configId)
  const local = parseModelRef(model).provider === 'ollama'
  if (individual && !local)
    throw invalidAcpParams(
      'These settings do not apply to the selected backend'
    )
  const inheritedThinking = thinkingEnabled ? current?.thinking : undefined
  const thinking = individual
    ? request.configId === THINKING
      ? request.value
      : String(inheritedThinking ?? 'auto')
    : values.thinking
  const profile = individual
    ? request.configId === PROFILE
      ? request.value
      : current?.contextProfile
    : values.contextProfile
  const mode = optionalChoice(thinking, [
    'true',
    'false',
    ...OLLAMA_THINKING_LEVELS,
  ] as const)
  if (!thinkingEnabled && mode !== undefined && mode !== 'false')
    throw invalidAcpParams(
      'Thinking cannot be enabled because Coral was started with --no-think'
    )
  const contextProfile = optionalChoice(profile, CONTEXT_PROFILES)
  const effort = optionalChoice(values.effort, HOSTED_EFFORTS)
  if (local ? effort : mode || contextProfile)
    throw invalidAcpParams(
      'These settings do not apply to the selected backend'
    )
  const inheritedContextProfile =
    individual && request.configId === THINKING && contextProfile !== undefined
  return {
    thinking: mode === 'true' ? true : mode === 'false' ? false : mode,
    contextProfile,
    effort,
    inheritedContextProfile,
  } as const
}
