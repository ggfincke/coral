// src/acp/model-controls.ts
// apply settings and model selection together so a rejected change is reversible

import type {
  SessionConfigOption,
  SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk/unstable'
import type { Agent } from '../agent/agent.js'
import { CONTEXT_PROFILES } from '../config/calibration.js'
import { HOSTED_EFFORTS } from '../providers/config.js'
import { parseModelRef } from '../providers/model-ref.js'
import { isPlainObject } from '../utils/guards.js'
import { invalidAcpParams } from './errors.js'

type Controls = ReturnType<Agent['getModelControls']>
export const SETTINGS_KEY = 'coral.dev/settings'
const THINKING = 'coral.thinking'
const PROFILE = 'coral.contextProfile'

export function controlOptions(controls?: Controls): SessionConfigOption[]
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
    options.push({
      id,
      name,
      type: 'select',
      currentValue: String(value ?? 'auto'),
      options: ['auto', ...choices].map((key) => ({
        value: key,
        name:
          key === 'true'
            ? 'On'
            : key === 'false'
              ? 'Off'
              : key.charAt(0).toUpperCase() + key.slice(1),
      })),
    })
  }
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
  current?: Controls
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
  const thinking = individual
    ? request.configId === THINKING
      ? request.value
      : String(current?.thinking ?? 'auto')
    : values.thinking
  const profile = individual
    ? request.configId === PROFILE
      ? request.value
      : current?.contextProfile
    : values.contextProfile
  const mode = optionalChoice(thinking, [
    'true',
    'false',
    'low',
    'medium',
    'high',
  ] as const)
  const contextProfile = optionalChoice(profile, CONTEXT_PROFILES)
  const effort = optionalChoice(values.effort, HOSTED_EFFORTS)
  if (local ? effort : mode || contextProfile)
    throw invalidAcpParams(
      'These settings do not apply to the selected backend'
    )
  return {
    thinking: mode === 'true' ? true : mode === 'false' ? false : mode,
    contextProfile,
    effort,
  } as const
}
