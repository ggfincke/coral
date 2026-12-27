// src/tui/shell/session-cost.ts
// format estimated costs consistently across footer and status

import { HOSTED_PROVIDERS } from '../../providers/model-ref.js'
import type { SessionCostSnapshot } from '../../types/session-cost.js'
import { sanitizeUntrustedText } from '../transcript/sanitize.js'

function formatCostAmount(usd: number): string
{
  return usd > 0 && usd < 0.01 ? '<$0.01' : `~$${usd.toFixed(2)}`
}

export function formatSessionCost(
  snapshot: SessionCostSnapshot
): string | undefined
{
  if (snapshot.entries.length === 0) return undefined
  let usd = 0
  let completePriced = 0
  let partial = snapshot.historicalUsageUnknown
  for (const entry of snapshot.entries)
  {
    const partialRequests = entry.partialRequests ?? 0
    usd += entry.usd
    completePriced += Math.max(
      0,
      entry.requests -
        entry.unpricedRequests -
        entry.missingUsageRequests -
        partialRequests
    )
    partial ||=
      entry.unpricedRequests > 0 ||
      entry.missingUsageRequests > 0 ||
      partialRequests > 0
  }
  if (
    completePriced === 0 &&
    usd === 0 &&
    snapshot.entries.some(
      (entry) =>
        entry.requests > 0 ||
        Object.values(entry.tokens).some((count) => count > 0)
    )
  )
    return 'cost unknown'
  return `${formatCostAmount(usd)}${partial ? '+' : ''}`
}

export function sessionCostStatusLines(
  snapshot: SessionCostSnapshot
): string[]
{
  const total = formatSessionCost(snapshot)
  if (!total && !snapshot.historicalUsageUnknown) return []
  const lines = [`  Session cost (USD, est): ${total ?? 'cost unknown'}`]
  for (const provider of HOSTED_PROVIDERS)
  {
    const entries = snapshot.entries.filter((entry) =>
      entry.model.startsWith(`${provider}/`)
    )
    if (entries.length === 0) continue
    const subtotal = formatSessionCost({
      ...snapshot,
      historicalUsageUnknown: false,
      entries,
    })
    lines.push(`    ${provider}: ${subtotal}`)
    for (const entry of entries)
    {
      const amount = formatSessionCost({
        ...snapshot,
        historicalUsageUnknown: false,
        entries: [entry],
      })
      const tokens = entry.tokens
      const requests =
        entry.requests > 0
          ? `${entry.requests} request${entry.requests === 1 ? '' : 's'}`
          : 'declined attempts'
      lines.push(
        `      ${sanitizeUntrustedText(entry.model)} (${sanitizeUntrustedText(entry.serviceTier)}): ${amount} · ${requests}`,
        `        input ${tokens.inputTokens}, output ${tokens.outputTokens}, cache read ${tokens.cacheReadTokens}, short write ${tokens.cacheWriteShortTokens}, long write ${tokens.cacheWriteLongTokens}`
      )
      if ((entry.partialRequests ?? 0) > 0)
        lines.push(
          `        ${entry.partialRequests} request(s) with partial pricing or incomplete usage`
        )
      if (entry.unpricedRequests > 0)
        lines.push(
          `        ${entry.unpricedRequests} request(s) with unavailable model/tier pricing`
        )
      if (entry.missingUsageRequests > 0)
        lines.push(
          `        ${entry.missingUsageRequests} request(s) with missing usage; charges unknown`
        )
    }
  }
  if (snapshot.historicalUsageUnknown)
  {
    lines.push(
      `    Tracked since this update (${snapshot.trackingStartedAt}); earlier spending is unknown.`
    )
  }
  return lines
}
