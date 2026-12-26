// src/acp/model-config.ts
// build and validate Coral's standard ACP model selector

import type {
  SessionConfigOption,
  SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk/unstable'
import { sortChatModels } from '../config/model-controls.js'
import type { Model } from '../types/inference.js'
import { invalidAcpParams } from './errors.js'

export const CORAL_MODEL_CONFIG_ID = 'model'

// chat models with the startup model first, then newest
export function availableModelNames(models: readonly Model[]): string[]
{
  return sortChatModels(models).map((model) => model.name)
}

export function buildModelConfigOption(
  currentModel: string,
  availableModels: readonly string[]
): SessionConfigOption
{
  const names = [currentModel, ...availableModels].filter(
    (name, index, values) => name && values.indexOf(name) === index
  )
  return {
    id: CORAL_MODEL_CONFIG_ID,
    name: 'Model',
    description: 'Ollama or hosted model used for this Coral session',
    category: 'model',
    type: 'select',
    currentValue: currentModel,
    options: names.map((name) => ({ value: name, name })),
  }
}

export function requestedModelFromConfigOption(
  request: SetSessionConfigOptionRequest
): string
{
  if (request.configId !== CORAL_MODEL_CONFIG_ID)
  {
    throw invalidAcpParams(
      `Unsupported session configuration option: ${request.configId}`
    )
  }
  if ('type' in request)
  {
    throw invalidAcpParams('The model configuration requires a select value')
  }
  return request.value
}

export function selectedModelFromRequest(
  request: SetSessionConfigOptionRequest,
  availableModels: readonly string[]
): string
{
  const value = requestedModelFromConfigOption(request)
  if (!availableModels.includes(value))
  {
    throw invalidAcpParams(`Unknown model: ${value}`)
  }
  return value
}
