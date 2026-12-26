// src/acp/effort-config.ts
// build and validate the ACP reasoning effort selector for hosted models

import type {
  SessionConfigOption,
  SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk/unstable'
import { hostedEffortChoices, supportedEffort } from '../providers/config.js'
import { parseModelRef } from '../providers/model-ref.js'
import type { HostedEffort } from '../types/inference.js'
import { invalidAcpParams } from './errors.js'

export const CORAL_EFFORT_CONFIG_ID = 'coral.effort'

const EFFORT_NAMES: Record<HostedEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

// auto also stands for a request that sends no effort, which can happen only
// when a model lacks the lowest level
function offersAuto(
  levels: readonly HostedEffort[],
  allowReset: boolean
): boolean
{
  return allowReset || !levels.includes('low')
}

// local models & hosted ones without effort levels get no selector; the value
// shown is the level a request really uses, not one the model would refuse
export function buildEffortConfigOption(
  model: string,
  override: HostedEffort | undefined,
  allowReset = false,
  reported?: readonly HostedEffort[]
): SessionConfigOption | undefined
{
  const choices = hostedEffortChoices(model, reported)
  if (!choices) return undefined
  const { levels, default: configured } = choices
  const auto = offersAuto(levels, allowReset)
  const selected = override && supportedEffort(override, levels)
  return {
    id: CORAL_EFFORT_CONFIG_ID,
    name: 'Reasoning effort',
    description: 'How hard the hosted model reasons before it answers',
    category: 'thought_level',
    type: 'select',
    currentValue:
      override && !selected
        ? 'provider-default'
        : (selected ?? (auto || !configured ? 'auto' : configured)),
    options: [
      ...(override && !selected
        ? [{ value: 'provider-default', name: 'Provider default' }]
        : []),
      ...(auto
        ? [
            {
              value: 'auto',
              name: configured ? `Auto (${EFFORT_NAMES[configured]})` : 'Auto',
            },
          ]
        : []),
      ...levels.map((value) => ({ value, name: EFFORT_NAMES[value] })),
    ],
  }
}

export function isEffortConfigRequest(
  request: SetSessionConfigOptionRequest
): boolean
{
  return request.configId === CORAL_EFFORT_CONFIG_ID
}

export function selectedEffort(
  request: SetSessionConfigOptionRequest,
  model: string,
  allowReset = false,
  reported?: readonly HostedEffort[],
  current?: HostedEffort
): HostedEffort | undefined
{
  if (parseModelRef(model).provider === 'ollama')
  {
    throw invalidAcpParams('Reasoning effort applies to hosted models only')
  }
  const levels = hostedEffortChoices(model, reported)?.levels
  if (!levels)
  {
    throw invalidAcpParams(
      'The selected model does not take a reasoning effort'
    )
  }
  if (
    current &&
    !supportedEffort(current, levels) &&
    request.value === 'provider-default'
  )
    return current
  if (
    offersAuto(levels, allowReset) &&
    isEffortConfigRequest(request) &&
    request.value === 'auto'
  )
    return undefined
  const effort =
    isEffortConfigRequest(request) && !('type' in request)
      ? levels.find((entry) => entry === request.value)
      : undefined
  if (!effort)
  {
    throw invalidAcpParams(
      `Unsupported Coral reasoning effort: ${String(request.value)}`
    )
  }
  return effort
}
