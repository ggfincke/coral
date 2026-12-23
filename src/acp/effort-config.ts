// src/acp/effort-config.ts
// build and validate the ACP reasoning effort selector for hosted models

import type {
  SessionConfigOption,
  SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk/unstable'
import { configuredHostedEffort, HOSTED_EFFORTS } from '../providers/config.js'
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

// local models take no effort, so the selector exists only for hosted ones;
// w/o a session override it shows the provider's configured value
export function buildEffortConfigOption(
  model: string,
  override: HostedEffort | undefined,
  allowReset = false
): SessionConfigOption | undefined
{
  const { provider } = parseModelRef(model)
  if (provider === 'ollama') return undefined
  return {
    id: CORAL_EFFORT_CONFIG_ID,
    name: 'Reasoning effort',
    description: 'How hard the hosted model reasons before it answers',
    category: 'thought_level',
    type: 'select',
    currentValue:
      override ?? (allowReset ? 'auto' : configuredHostedEffort(provider)),
    options: [
      ...(allowReset
        ? [
            {
              value: 'auto',
              name: `Auto (${EFFORT_NAMES[configuredHostedEffort(provider)]})`,
            },
          ]
        : []),
      ...HOSTED_EFFORTS.map((value) => ({ value, name: EFFORT_NAMES[value] })),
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
  allowReset = false
): HostedEffort | undefined
{
  if (parseModelRef(model).provider === 'ollama')
  {
    throw invalidAcpParams('Reasoning effort applies to hosted models only')
  }
  if (allowReset && isEffortConfigRequest(request) && request.value === 'auto')
    return undefined
  const effort =
    isEffortConfigRequest(request) && !('type' in request)
      ? HOSTED_EFFORTS.find((entry) => entry === request.value)
      : undefined
  if (!effort)
  {
    throw invalidAcpParams(
      `Unsupported Coral reasoning effort: ${String(request.value)}`
    )
  }
  return effort
}
