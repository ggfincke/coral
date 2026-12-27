// src/acp/prompt.ts
// normalize baseline ACP prompt content into one Coral turn

import type { ContentBlock } from '@agentclientprotocol/sdk/unstable'
import { isPlainObject } from '../utils/guards.js'
import { sanitizeUntrustedLine } from '../utils/untrusted-text.js'
import { invalidAcpParams } from './errors.js'

export const USER_GOAL_KEY = 'coral.dev/userGoal'
const MAX_PROMPT_BYTES = 1_048_576

// offsets count UTF-16 units within one raw text block, before joining links
export function readUserGoal(
  blocks: readonly ContentBlock[],
  span: unknown
): string | undefined
{
  if (!isPlainObject(span)) return undefined
  const { block, start, end } = span
  if (
    typeof block !== 'number' ||
    !Number.isSafeInteger(block) ||
    block < 0 ||
    block >= blocks.length ||
    typeof start !== 'number' ||
    !Number.isSafeInteger(start) ||
    typeof end !== 'number' ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end
  )
    return undefined
  const source = blocks[block]
  if (source?.type !== 'text' || end > source.text.length) return undefined
  const goal = source.text.slice(start, end)
  return goal.isWellFormed() && goal.trim() ? goal : undefined
}

// text and resource_link are the protocol baseline; a link becomes a plain
// one-line reference the model can open with its own tools, never a fetch
export function normalizeAcpPrompt(blocks: readonly ContentBlock[]): string
{
  const parts = blocks.map((block) =>
  {
    if (block.type === 'text') return block.text
    if (block.type === 'resource_link')
      return `[Referenced resource: ${sanitizeUntrustedLine(block.name)} (${sanitizeUntrustedLine(block.uri)})]`
    throw invalidAcpParams(
      `Unsupported prompt content type: ${block.type}; Coral supports text and resource_link only`
    )
  })
  const prompt = parts.join('\n\n')

  if (!prompt.trim())
  {
    throw invalidAcpParams('Prompt content must not be empty')
  }
  if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES)
  {
    throw invalidAcpParams(
      `Prompt content exceeds the ${MAX_PROMPT_BYTES}-byte limit`
    )
  }
  return prompt
}
