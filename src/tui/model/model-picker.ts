// src/tui/model/model-picker.ts
// format startup model selection for the TUI

import chalk from 'chalk'
import {
  isOllamaCloudModel,
  sortChatModels,
} from '../../config/model-controls.js'
import { API_KEY_ENV } from '../../providers/config.js'
import {
  HOSTED_PROVIDERS,
  parseModelRef,
  type HostedProvider,
} from '../../providers/model-ref.js'
import type { ListedModelsByBackend } from '../../providers/router.js'
import type { Model } from '../../types/inference.js'
import { formatBytes } from '../../utils/bytes.js'
import { clamp } from '../../utils/clamp.js'
import { toErrorMessage } from '../../utils/errors.js'
import { style } from '../theme.js'
import { sanitizeUntrustedLine } from '../../utils/untrusted-text.js'
import { padEnd, truncateLine, visibleWidth } from '../wrap.js'
import { pickedRow } from '../palette/palette.js'

// hosted & Ollama cloud models have no local weights to size
function modelSizeLabel(model: Model): string
{
  return model.size === undefined || isOllamaCloudModel(model)
    ? 'cloud'
    : formatBytes(model.size)
}

export function sortModels(models: readonly Model[]): Model[]
{
  return sortChatModels(models)
}

// why a hosted provider offers no chat models; undefined when it lists some
export function hostedListingGap(
  provider: HostedProvider,
  listed: ListedModelsByBackend
): string | undefined
{
  const error = listed.hostedErrors?.[provider]
  if (error !== undefined) return toErrorMessage(error)
  if (!listed.backends[provider])
  {
    return `No API key is set for ${provider}/ models; set ${API_KEY_ENV[provider]} and restart Coral`
  }
  return sortModels(listed.models).some(
    (model) => parseModelRef(model.name).provider === provider
  )
    ? undefined
    : `The ${provider}/ listing has no chat models`
}

// one line per backend that should have listed models but did not. a provider
// w/o a key counts only when the session's own model needs it
export function modelListNotice(
  listed: ListedModelsByBackend,
  host: string,
  sessionModel?: string
): string
{
  const lines: string[] = []
  if (!listed.backends.ollama)
  {
    lines.push(
      listed.ollamaError === undefined
        ? `Cannot reach Ollama at ${host}`
        : toErrorMessage(listed.ollamaError)
    )
  }
  const needed = sessionModel && parseModelRef(sessionModel).provider
  for (const provider of HOSTED_PROVIDERS)
  {
    const keyFound =
      listed.backends[provider] || listed.hostedErrors?.[provider] !== undefined
    const gap = hostedListingGap(provider, listed)
    if (gap && (keyFound || provider === needed)) lines.push(gap)
  }
  return lines.map(sanitizeUntrustedLine).join('\n')
}

export function buildModelPickerLines(
  models: Model[],
  selectedIndex: number,
  width: number,
  height: number,
  hasSession = false,
  notice = ''
): string[]
{
  const columns = Math.max(Math.floor(width), 0)
  const rows = Math.max(Math.floor(height), 0)
  if (columns === 0 || rows === 0) return []
  const reasons = notice ? notice.split('\n') : []
  const noticeLine = (line: string) =>
    style('warning')(sanitizeUntrustedLine(line))

  if (models.length === 0)
  {
    return [
      style('error').bold('No models found'),
      ...reasons.map(noticeLine),
      style('muted')(
        notice
          ? 'Fix the problem above, pull an Ollama model, or pass --model.'
          : 'Pull an Ollama model, set ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY, or pass --model.'
      ),
    ]
      .slice(0, rows)
      .map((line) => truncateLine(line, columns))
  }

  const safeIndex = clamp(selectedIndex, 0, models.length - 1)
  const selected = models[safeIndex]!
  const lines: string[] = []
  if (rows >= 2) lines.push(style('primary').bold('Select a model'))
  if (rows >= 3)
  {
    lines.push(
      style('muted')(
        `enter selects · ↑↓ or j/k moves · esc/ctrl+c ${hasSession ? 'returns to chat' : 'quits'}`
      )
    )
  }
  if (reasons.length > 0 && rows >= 4)
  {
    // rows the title, keys, one model, its count & its details already claim;
    // reasons that do not fit beside them share the last notice row
    const claimed = rows >= 8 ? 8 : rows >= 6 ? 5 : 4
    const last = Math.max(rows - claimed, 1) - 1
    const shown = [...reasons.slice(0, last), reasons.slice(last).join(' · ')]
    lines.push(...shown.filter(Boolean).map(noticeLine))
  }
  if (rows >= 8) lines.push('')

  const detailRows = rows >= 8 ? 3 : rows >= 5 ? 1 : 0
  const countRows =
    rows >= 6 && models.length > rows - lines.length - detailRows ? 1 : 0
  const visibleCount = Math.max(rows - lines.length - detailRows - countRows, 1)
  const start = clamp(
    safeIndex - Math.floor(visibleCount / 2),
    0,
    Math.max(models.length - visibleCount, 0)
  )
  const end = Math.min(start + visibleCount, models.length)
  for (let index = start; index < end; index += 1)
  {
    const model = models[index]!
    const active = index === safeIndex
    const size = columns >= 32 ? modelSizeLabel(model) : ''
    const nameWidth = Math.max(
      columns - 3 - (size ? visibleWidth(size) + 2 : 0),
      0
    )
    const name = padEnd(
      truncateLine(sanitizeUntrustedLine(model.name), nameWidth),
      nameWidth
    )
    lines.push(
      pickedRow(
        `${active ? chalk.bold(name) : name}${size ? `  ${active ? size : style('muted')(size)}` : ''}`,
        active,
        columns
      )
    )
  }

  if (countRows)
  {
    lines.push(
      style('muted')(`Showing ${start + 1}-${end} of ${models.length}`)
    )
  }
  if (detailRows >= 3) lines.push('')
  if (detailRows >= 1)
    lines.push(
      style('muted')(`Selected: ${sanitizeUntrustedLine(selected.name)}`)
    )
  if (detailRows >= 3)
  {
    lines.push(
      style('muted')(
        selected.size === undefined
          ? 'Hosted API · billed per token'
          : isOllamaCloudModel(selected)
            ? 'Ollama cloud · runs on remote servers'
            : `Size: ${formatBytes(selected.size)} · Modified: ${sanitizeUntrustedLine(selected.modified_at ?? '')}`
      )
    )
  }

  return lines.slice(0, rows).map((line) => truncateLine(line, columns))
}
