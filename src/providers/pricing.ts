// src/providers/pricing.ts
// published USD rates per million tokens, verified 2026-10-30 unless noted

import type { BillingUsage } from '../types/session-cost.js'

type Rates = readonly (number | null)[]
interface RateCard
{
  threshold?: number
  standard: Rates
  standardLong?: Rates
  flex?: Rates
  flexLong?: Rates
  fast?: Rates
  fastLong?: Rates
  ultrafast?: Rates
  ultrafastLong?: Rates
}

// sources: developers.openai.com/api/docs/pricing,
// platform.claude.com/docs/en/about-claude/pricing,
// & ai.google.dev/gemini-api/docs/pricing
const OPENAI_RATES: Record<string, RateCard> = {
  // read from OpenAI's page on 2026-12-25. ultrafast is left out: its price is
  // a promotion that ends on 2027-02-28
  'openai/gpt-6.3-astra': {
    threshold: 272_000,
    standard: [8, 40, 0.4, 10, 20],
    standardLong: [16, 60, 0.8, 20, 40],
    fast: [16, 80, 0.8, 20, 40],
    fastLong: [32, 120, 1.6, 40, 80],
  },
  'openai/gpt-6.2-astra': {
    threshold: 272_000,
    standard: [8, 40, 0.4, 10, 20],
    standardLong: [16, 60, 0.8, 20, 40],
    fast: [16, 80, 0.8, 20, 40],
    fastLong: [32, 120, 1.6, 40, 80],
  },
  'openai/gpt-6.2-sol': {
    threshold: 272_000,
    standard: [2, 10, 0.1, 2.5, 5],
    standardLong: [4, 15, 0.2, 5, 10],
    fast: [4, 20, 0.2, 5, 10],
    fastLong: [8, 30, 0.4, 10, 20],
  },
  'openai/gpt-6-astra': {
    threshold: 272_000,
    standard: [10, 50, 1, 12.5, 25],
    standardLong: [20, 75, 2, 25, 50],
    flex: [5, 25, 0.5, 6.25, 12.5],
    flexLong: [10, 37.5, 1, 12.5, 25],
    fast: [20, 100, 2, 25, 50],
    fastLong: [40, 150, 4, 50, 100],
    ultrafast: [60, 300, 6, 75, 150],
    ultrafastLong: [120, 450, 12, 150, 300],
  },
  'openai/gpt-6.1-sol': {
    threshold: 272_000,
    standard: [2, 10, 0.1, 2.5, 5],
    standardLong: [4, 15, 0.2, 5, 10],
    flex: [1, 5, 0.05, 1.25, 2.5],
    flexLong: [2, 7.5, 0.1, 2.5, 5],
    fast: [4, 20, 0.2, 5, 10],
    fastLong: [8, 30, 0.4, 10, 20],
    ultrafast: [12, 60, 0.6, 15, 30],
    ultrafastLong: [24, 90, 1.2, 30, 60],
  },
  'openai/gpt-6.1-terra': {
    threshold: 272_000,
    standard: [1, 5, 0.05, 1.25, 2.5],
    standardLong: [2, 7.5, 0.1, 2.5, 5],
    flex: [0.5, 2.5, 0.025, 0.625, 1.25],
    flexLong: [1, 3.75, 0.05, 1.25, 2.5],
    fast: [2, 10, 0.1, 2.5, 5],
    fastLong: [4, 15, 0.2, 5, 10],
  },
  'openai/gpt-6-luna': {
    threshold: 272_000,
    standard: [0.1, 0.5, 0.01, 0.125, 0.25],
    standardLong: [0.2, 0.75, 0.02, 0.25, 0.5],
    flex: [0.05, 0.25, 0.005, 0.0625, 0.125],
    flexLong: [0.1, 0.375, 0.01, 0.125, 0.25],
    fast: [0.2, 1, 0.02, 0.25, 0.5],
    fastLong: [0.4, 1.5, 0.04, 0.5, 1],
  },
  'openai/gpt-6-sol': {
    threshold: 272_000,
    standard: [2, 10, 0.2, 2.5, 5],
    standardLong: [4, 15, 0.4, 5, 10],
    flex: [1, 5, 0.1, 1.25, 2.5],
    flexLong: [2, 7.5, 0.2, 2.5, 5],
    fast: [4, 20, 0.4, 5, 10],
    fastLong: [8, 30, 0.8, 10, 20],
  },
  'openai/gpt-5.6-sol': {
    threshold: 272_000,
    standard: [4, 20, 0.4, 5, 10],
    standardLong: [8, 30, 0.8, 10, 20],
    flex: [2, 10, 0.2, 2.5, 5],
    flexLong: [4, 15, 0.4, 5, 10],
    fast: [8, 40, 0.8, 10, 20],
    fastLong: [16, 60, 1.6, 20, 40],
  },
  'openai/gpt-5.6-terra': {
    threshold: 272_000,
    standard: [2, 12, 0.2, 2.5, 5],
    standardLong: [4, 18, 0.4, 5, 10],
    flex: [1, 6, 0.1, 1.25, 2.5],
    flexLong: [2, 9, 0.2, 2.5, 5],
    fast: [4, 24, 0.4, 5, 10],
    fastLong: [8, 36, 0.8, 10, 20],
  },
  'openai/gpt-5.6-luna': {
    threshold: 272_000,
    standard: [0.2, 1.2, 0.02, 0.25, 0.5],
    standardLong: [0.4, 1.8, 0.04, 0.5, 1],
    flex: [0.1, 0.6, 0.01, 0.125, 0.25],
    flexLong: [0.2, 0.9, 0.02, 0.25, 0.5],
    fast: [0.4, 2.4, 0.04, 0.5, 1],
    fastLong: [0.8, 3.6, 0.08, 1, 2],
  },
  'openai/gpt-5.5': {
    threshold: 272_000,
    standard: [5, 30, 0.5, null, null],
    standardLong: [10, 45, 1, null, null],
    flex: [2.5, 15, 0.25, null, null],
    flexLong: [5, 22.5, 0.5, null, null],
    fast: [12.5, 75, 1.25, null, null],
    fastLong: [null, null, null, null, null],
  },
  'openai/gpt-5.5-pro': {
    threshold: 272_000,
    standard: [30, 180, null, null, null],
    standardLong: [60, 270, null, null, null],
    flex: [15, 90, null, null, null],
    flexLong: [null, null, null, null, null],
  },
  'openai/gpt-5.4': {
    threshold: 272_000,
    standard: [2.5, 15, 0.25, null, null],
    standardLong: [5, 22.5, 0.5, null, null],
    flex: [1.25, 7.5, 0.13, null, null],
    flexLong: [2.5, 11.25, 0.25, null, null],
    fast: [5, 30, 0.5, null, null],
    fastLong: [null, null, null, null, null],
  },
  'openai/gpt-5.4-pro': {
    threshold: 272_000,
    standard: [30, 180, null, null, null],
    standardLong: [60, 270, null, null, null],
    flex: [15, 90, null, null, null],
    flexLong: [30, 135, null, null, null],
  },
  'openai/gpt-5.4-mini': {
    standard: [0.75, 4.5, 0.075, null, null],
    flex: [0.375, 2.25, 0.0375, null, null],
    fast: [1.5, 9, 0.15, null, null],
  },
  'openai/gpt-5.4-nano': {
    standard: [0.2, 1.25, 0.02, null, null],
    flex: [0.1, 0.625, 0.01, null, null],
  },
  'openai/gpt-5.2': {
    standard: [1.75, 14, 0.175, null, null],
    flex: [0.875, 7, 0.0875, null, null],
    fast: [3.5, 28, 0.35, null, null],
  },
  'openai/gpt-5.2-pro': {
    standard: [21, 168, null, null, null],
  },
  'openai/gpt-5.1': {
    standard: [1.25, 10, 0.125, null, null],
    flex: [0.625, 5, 0.0625, null, null],
    fast: [2.5, 20, 0.25, null, null],
  },
  'openai/gpt-5': {
    standard: [1.25, 10, 0.125, null, null],
    flex: [0.625, 5, 0.0625, null, null],
    fast: [2.5, 20, 0.25, null, null],
  },
  'openai/gpt-5-mini': {
    standard: [0.25, 2, 0.025, null, null],
    flex: [0.125, 1, 0.0125, null, null],
    fast: [0.45, 3.6, 0.045, null, null],
  },
  'openai/gpt-5-nano': {
    standard: [0.05, 0.4, 0.005, null, null],
    flex: [0.025, 0.2, 0.0025, null, null],
  },
  'openai/gpt-5-pro': {
    standard: [15, 120, null, null, null],
  },
  'openai/gpt-4.1': {
    standard: [2, 8, 0.5, null, null],
    fast: [3.5, 14, 0.875, null, null],
  },
  'openai/gpt-4.1-mini': {
    standard: [0.4, 1.6, 0.1, null, null],
    fast: [0.7, 2.8, 0.175, null, null],
  },
  'openai/gpt-4.1-nano': {
    standard: [0.1, 0.4, 0.025, null, null],
    fast: [0.2, 0.8, 0.05, null, null],
  },
  'openai/gpt-4o': {
    standard: [2.5, 10, 1.25, null, null],
    fast: [4.25, 17, 2.125, null, null],
  },
  'openai/gpt-4o-2024-05-13': {
    standard: [5, 15, null, null, null],
    fast: [8.75, 26.25, null, null, null],
  },
  'openai/gpt-4o-mini': {
    standard: [0.15, 0.6, 0.075, null, null],
    fast: [0.25, 1, 0.125, null, null],
  },
  'openai/o1': {
    standard: [15, 60, 7.5, null, null],
  },
  'openai/o1-pro': {
    standard: [150, 600, null, null, null],
  },
  'openai/o3-pro': {
    standard: [20, 80, null, null, null],
  },
  'openai/o3': {
    standard: [2, 8, 0.5, null, null],
    flex: [1, 4, 0.25, null, null],
    fast: [3.5, 14, 0.875, null, null],
  },
  'openai/o4-mini': {
    standard: [1.1, 4.4, 0.275, null, null],
    flex: [0.55, 2.2, 0.138, null, null],
    fast: [2, 8, 0.5, null, null],
  },
  'openai/o3-mini': {
    standard: [1.1, 4.4, 0.55, null, null],
  },
  'openai/gpt-4-turbo-2024-04-09': {
    standard: [10, 30, null, null, null],
  },
  'openai/gpt-4-0613': {
    standard: [30, 60, null, null, null],
  },
  'openai/gpt-3.5-turbo': { standard: [0.5, 1.5, null, null, null] },
  'openai/gpt-3.5-turbo-0125': {
    standard: [0.5, 1.5, null, null, null],
  },
}

function claude(input: number, output: number, read = input / 10): RateCard
{
  return { standard: [input, output, read, input * 1.25, input * 2] }
}

const ANTHROPIC_RATES: Record<string, RateCard> = {
  // read from Anthropic's page on 2026-12-25
  'anthropic/claude-fable-5-2': claude(8, 40, 0.2),
  'anthropic/claude-mythos-5-2': claude(8, 40, 0.2),
  'anthropic/claude-fable-5-1': claude(10, 50, 0.25),
  'anthropic/claude-mythos-5-1': claude(10, 50, 0.25),
  'anthropic/claude-fable-5': claude(10, 50, 1),
  'anthropic/claude-mythos-5': claude(10, 50, 1),
  'anthropic/claude-opus-5-5': {
    ...claude(4, 20, 0.2),
    fast: [8, 40, 0.4, 10, 16],
  },
  'anthropic/claude-opus-5': { ...claude(5, 25), fast: [10, 50, 1, 12.5, 20] },
  'anthropic/claude-opus-4-8': {
    ...claude(5, 25),
    fast: [10, 50, 1, 12.5, 20],
  },
  'anthropic/claude-opus-4-7': claude(5, 25),
  'anthropic/claude-opus-4-6': claude(5, 25),
  'anthropic/claude-opus-4-5': claude(5, 25),
  'anthropic/claude-opus-4-1': claude(15, 75),
  'anthropic/claude-opus-4': claude(15, 75),
  'anthropic/claude-sonnet-5-5': claude(2, 10, 0.1),
  'anthropic/claude-sonnet-5': claude(2, 10, 0.2),
  'anthropic/claude-sonnet-4-6': claude(3, 15),
  'anthropic/claude-sonnet-4-5': claude(3, 15),
  'anthropic/claude-sonnet-4': claude(3, 15),
  'anthropic/claude-haiku-5-5': {
    ...claude(0.1, 0.5),
    threshold: 100_000,
    standardLong: [0.5, 2.5, 0.05, 0.625, 1],
  },
  'anthropic/claude-haiku-4-5': claude(1, 5),
  'anthropic/claude-3-5-haiku-20241022': claude(0.8, 4),
}

const GOOGLE_RATES: Record<string, RateCard> = {
  // read from Google's page on 2026-12-27; it reports no cache-write count, so
  // Gemini 4 & Helium inputs (4, 3 & 1.5) carry the 1.25x write rate due
  // 2027-01-12. the 3.8 & 3.6 Flash rates are the ones due 2027-01-01
  'google/gemini-4-carbon': { standard: [5, 20, 0.2, null, null] },
  'google/gemini-4-neon': { standard: [3.75, 15, 0.15, null, null] },
  'google/gemini-helium': { standard: [1.875, 7.5, 0.075, null, null] },
  'google/gemini-4-hydrogen': { standard: [1.875, 7.5, 0.075, null, null] },
  'google/gemini-3.8-flash': { standard: [1.5, 7.5, 0.15, null, null] },
  'google/gemini-3.6-flash': { standard: [1.5, 7.5, 0.15, null, null] },
  'google/gemini-3.5-flash-lite': { standard: [0.3, 2.5, 0.03, null, null] },
  'google/gemini-3.1-flash-lite': { standard: [0.25, 1.5, 0.025, null, null] },
  'google/gemini-3.1-pro-preview': {
    threshold: 200_000,
    standard: [2, 12, 0.2, null, null],
    standardLong: [4, 18, 0.4, null, null],
  },
  'google/gemini-3.1-pro-preview-customtools': {
    threshold: 200_000,
    standard: [2, 12, 0.2, null, null],
    standardLong: [4, 18, 0.4, null, null],
  },
  'google/gemini-3-flash-preview': { standard: [0.5, 3, 0.05, null, null] },
}

// providers report dated snapshots (gpt-5-nano-2025-08-07, claude-haiku-4-5-20251001);
// an exact entry wins so differently priced snapshots keep their own rates
const SNAPSHOT_SUFFIX = /-(\d{4}-\d{2}-\d{2}|\d{8})$/

function rateCard(model: string): RateCard | undefined
{
  const table = model.startsWith('anthropic/')
    ? ANTHROPIC_RATES
    : model.startsWith('google/')
      ? GOOGLE_RATES
      : model.startsWith('openai/')
        ? OPENAI_RATES
        : undefined
  if (!table) return undefined
  return table[model] ?? table[model.replace(SNAPSHOT_SUFFIX, '')]
}

export interface PricedAttempt
{
  attempt: BillingUsage
  validTokens: boolean
  costUsd: number | undefined
}

export interface BillingPriceBreakdown
{
  serving: PricedAttempt
  additional: PricedAttempt[]
  completeUsd: number | undefined
  incomplete: boolean
}

function tokenValues(usage: BillingUsage): number[]
{
  return [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteShortTokens,
    usage.cacheWriteLongTokens,
  ]
}

function hasValidTokens(values: readonly number[]): boolean
{
  return values.every((value) => Number.isSafeInteger(value) && value >= 0)
}

function estimateSingleAttempt(
  usage: BillingUsage,
  values: readonly number[]
): number | undefined
{
  const openai = usage.model.startsWith('openai/')
  const card = rateCard(usage.model)
  if (!card) return undefined
  const tier =
    usage.serviceTier === 'default' || usage.serviceTier === 'standard'
      ? 'standard'
      : usage.serviceTier === 'priority' && openai
        ? 'fast'
        : usage.serviceTier
  if (!['standard', 'flex', 'fast', 'ultrafast'].includes(tier))
    return undefined
  const input =
    usage.inputTokens +
    usage.cacheReadTokens +
    usage.cacheWriteShortTokens +
    usage.cacheWriteLongTokens
  const long = card.threshold !== undefined && input > card.threshold
  const rates = card[(tier + (long ? 'Long' : '')) as keyof RateCard] as
    Rates | undefined
  if (!rates) return undefined
  let cost = 0
  for (let index = 0; index < values.length; index++)
  {
    // models without a cache-write price bill those tokens as plain input
    const rate = rates[index] ?? (index >= 3 ? rates[0] : null)
    if (values[index]! > 0 && (rate === null || rate === undefined))
      return undefined
    cost += (values[index]! * (rate ?? 0)) / 1_000_000
  }
  return cost
}

function priceAttempt(attempt: BillingUsage): PricedAttempt
{
  const values = tokenValues(attempt)
  const validTokens = hasValidTokens(values)
  const costUsd = validTokens
    ? estimateSingleAttempt(attempt, values)
    : undefined
  return { attempt, validTokens, costUsd }
}

// price serving and declined attempts once at their own model, tier & threshold
export function priceBillingUsage(usage: BillingUsage): BillingPriceBreakdown
{
  const extraAttempts = usage.additionalAttempts ?? []
  const serving = priceAttempt(usage)
  const additional = extraAttempts.map(priceAttempt)
  let total = 0
  let incomplete =
    Boolean(usage.incomplete) ||
    extraAttempts.some((attempt) => attempt.incomplete)
  for (const item of [serving, ...additional])
  {
    if (item.costUsd === undefined) incomplete = true
    else total += item.costUsd
  }
  return {
    serving,
    additional,
    completeUsd: incomplete ? undefined : total,
    incomplete,
  }
}

// unsupported model/tier combinations or incomplete usage stay unpriced
export function estimateRequestCost(usage: BillingUsage): number | undefined
{
  return priceBillingUsage(usage).completeUsd
}
