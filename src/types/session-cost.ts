// src/types/session-cost.ts
// provider billing usage and durable session cost values

export interface BillingTokens
{
  inputTokens: number
  cacheReadTokens: number
  cacheWriteShortTokens: number
  cacheWriteLongTokens: number
  outputTokens: number
}

export interface BillingAttempt extends BillingTokens
{
  model: string
  serviceTier: string
  // true when provider usage omitted or left an attempt's billing ambiguous
  incomplete?: boolean
}

export interface BillingUsage extends BillingAttempt
{
  // one entry per billable decline before the serving model took over
  additionalAttempts?: BillingAttempt[]
}

export interface SessionCostEntry
{
  model: string
  serviceTier: string
  usd: number
  requests: number
  unpricedRequests: number
  missingUsageRequests: number
  // logical requests with mixed known/unknown pricing or incomplete usage
  partialRequests?: number
  tokens: BillingTokens
}

export interface SessionCostSnapshot
{
  version: 1
  currency: 'USD'
  trackingStartedAt: string
  historicalUsageUnknown: boolean
  entries: SessionCostEntry[]
}
