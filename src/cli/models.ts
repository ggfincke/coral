// src/cli/models.ts
// expose the same hosted and local inventory to external model pickers

import { configuredHostedEffort, HOSTED_EFFORTS } from '../providers/config.js'
import { parseModelRef } from '../providers/model-ref.js'
import { createInferenceClient } from '../providers/router.js'
import type { HostedEffort } from '../types/inference.js'
import { toErrorMessage } from '../utils/errors.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import type { CliOptions } from './args.js'

interface ModelEntry
{
  name: string
  // hosted models only; lets a picker offer effort before a session exists
  effort?: { default: HostedEffort; levels: readonly HostedEffort[] }
}

function modelEntry(name: string): ModelEntry
{
  const { provider } = parseModelRef(name)
  if (provider === 'ollama') return { name }
  return {
    name,
    effort: {
      default: configuredHostedEffort(provider),
      levels: HOSTED_EFFORTS,
    },
  }
}

export async function runModelsCli(options: CliOptions): Promise<number>
{
  try
  {
    const available = await createInferenceClient(options.host).listModels(
      AbortSignal.timeout(8_000)
    )
    const models = [...new Set(available.map((model) => model.name))].map(
      modelEntry
    )
    // names come from the host, so a terminal gets them without control
    // sequences while pipes keep the raw bytes
    const names = models.map((model) => model.name).join('\n')
    console.log(
      options.json
        ? JSON.stringify({ models })
        : process.stdout.isTTY
          ? sanitizeUntrustedText(names)
          : names
    )
    return 0
  }
  catch (error)
  {
    const message = `Cannot list Coral models: ${toErrorMessage(error)}`
    console.error(
      process.stderr.isTTY ? sanitizeUntrustedText(message) : message
    )
    return 1
  }
}
