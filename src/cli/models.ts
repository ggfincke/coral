// src/cli/models.ts
// expose the same hosted and local inventory to external model pickers

import { resolve } from 'node:path'
import {
  collectModelDetails,
  collectModelInventory,
  type ModelInventoryOutput,
} from '../inventory/models.js'
import { toErrorMessage } from '../utils/errors.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import { parseModelRef } from '../providers/model-ref.js'
import type { CliOptions } from './args.js'

// details come from built-in limits when a hosted provider refuses its key, so
// only the model listing shows whether that provider can be used
async function inspectModels(
  options: CliOptions,
  names: readonly string[]
): Promise<ModelInventoryOutput>
{
  const { host } = options
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd()
  const hosted = names.some(
    (name) => parseModelRef(name.trim()).provider !== 'ollama'
  )
  const [details, listed] = await Promise.all([
    collectModelDetails({ names, cwd, host }),
    // text output prints names only
    options.json && hosted
      ? collectModelInventory({ host }).catch(() => undefined)
      : undefined,
  ])
  const { ollama, openai, anthropic } = details.backends
  return {
    ...details,
    backends: {
      ollama,
      openai: openai && listed?.backends.openai === true,
      anthropic: anthropic && listed?.backends.anthropic === true,
    },
  }
}

export async function runModelsCli(options: CliOptions): Promise<number>
{
  try
  {
    const inventory =
      options.details !== undefined
        ? await inspectModels(options, options.details)
        : await collectModelInventory({ host: options.host })

    // names come from the host, so a terminal gets them without control
    // sequences while pipes keep the raw bytes
    const names = inventory.models.map((model) => model.name).join('\n')
    console.log(
      options.json
        ? JSON.stringify(inventory)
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
