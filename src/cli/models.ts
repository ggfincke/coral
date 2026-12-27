// src/cli/models.ts
// expose the same hosted and local inventory to external model pickers

import { resolve } from 'node:path'
import {
  collectModelDetails,
  collectModelInventory,
  MAX_MODEL_DETAILS_BATCH,
  type ModelInventoryOutput,
} from '../inventory/models.js'
import { isLoopbackOllamaHost } from '../ollama/host.js'
import { isSessionDirectory } from '../session/resume.js'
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
  const cwd = resolve(options.cwd ?? process.cwd())
  if (!isSessionDirectory(cwd))
    throw new Error(`Not a workspace directory: ${cwd}`)
  if (new Set(names.map((name) => name.trim())).size > MAX_MODEL_DETAILS_BATCH)
    console.error(
      `Only the first ${MAX_MODEL_DETAILS_BATCH} models are inspected; ask for the rest in another call.`
    )
  const hosted = names.some(
    (name) => parseModelRef(name.trim()).provider !== 'ollama'
  )
  const [details, listed] = await Promise.all([
    collectModelDetails({ names, cwd, host }),
    hosted ? collectModelInventory({ host }).catch(() => undefined) : undefined,
  ])
  const { ollama, openai, anthropic, google } = details.backends
  return {
    ...details,
    backends: {
      ollama,
      openai: openai && listed?.backends.openai === true,
      anthropic: anthropic && listed?.backends.anthropic === true,
      google: google && listed?.backends.google === true,
    },
  }
}

// a pull command helps only where Ollama answered on this machine
function noModelsMessage(ollama: boolean, host: string): string
{
  const hint =
    ollama && isLoopbackOllamaHost(host)
      ? ' Pull one with `ollama pull <model>`.'
      : ''
  return `No chat models found.${hint}`
}

export async function runModelsCli(options: CliOptions): Promise<number>
{
  try
  {
    // names alone would hide a failed lookup, so details are always JSON
    if (options.details !== undefined)
    {
      const details = await inspectModels(options, options.details)
      console.log(JSON.stringify(details))
      return 0
    }
    const inventory = await collectModelInventory({ host: options.host })
    if (options.json) console.log(JSON.stringify(inventory))
    else if (inventory.models.length === 0)
      console.error(noModelsMessage(inventory.backends.ollama, options.host))
    else
    {
      // names come from the host, so a terminal gets them without control
      // sequences while pipes keep the raw bytes
      const names = inventory.models.map((model) => model.name).join('\n')
      console.log(process.stdout.isTTY ? sanitizeUntrustedText(names) : names)
    }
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
