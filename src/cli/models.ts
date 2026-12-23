// src/cli/models.ts
// expose the same hosted and local inventory to external model pickers

import { resolve } from 'node:path'
import {
  collectModelDetails,
  collectModelInventory,
} from '../inventory/models.js'
import { toErrorMessage } from '../utils/errors.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import type { CliOptions } from './args.js'

export async function runModelsCli(options: CliOptions): Promise<number>
{
  try
  {
    const inventory =
      options.details !== undefined
        ? await collectModelDetails({
            names: options.details,
            cwd: options.cwd ? resolve(options.cwd) : process.cwd(),
            host: options.host,
          })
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
