// src/calibration/workload.ts
// generate varied TypeScript modules & questions w/ one right answer

import { QUESTIONS_PER_ROUND } from './policy.js'

// the same seed asks the same questions on every machine & every run. changing
// the text below means bumping ACCURACY_WORKLOAD_VERSION in config/calibration
const SEED = 20_261_221
const ROUNDS = 2

const AREAS = [
  'billing',
  'catalog',
  'search',
  'auth',
  'media',
  'orders',
  'notify',
  'sync',
  'report',
  'ledger',
  'export',
  'intake',
  'routing',
  'metrics',
  'support',
  'archive',
]
const NOUNS = [
  'invoice',
  'session',
  'cursor',
  'batch',
  'quota',
  'shard',
  'token',
  'ticket',
  'cache',
  'upload',
  'digest',
  'feed',
  'badge',
  'payout',
  'refund',
  'parcel',
  'voucher',
  'channel',
  'replica',
  'webhook',
  'profile',
  'locale',
  'segment',
  'tenant',
  'widget',
  'snapshot',
  'transfer',
  'reminder',
  'coupon',
  'mailbox',
  'device',
  'lease',
]
const ROLES = [
  'window',
  'policy',
  'gate',
  'queue',
  'planner',
  'budget',
  'index',
  'tracker',
  'resolver',
  'limits',
  'router',
  'filter',
  'monitor',
  'loader',
  'mapper',
  'store',
]
const REGIONS = ['north', 'south', 'east', 'west']
const STATES = ['expired', 'missing', 'locked', 'stale']
const COLORS = [
  'amber',
  'cobalt',
  'crimson',
  'indigo',
  'jade',
  'ochre',
  'pearl',
  'russet',
  'scarlet',
  'teal',
  'umber',
  'violet',
]
const MODULE_NAMES = AREAS.length * NOUNS.length * ROLES.length
// shares no factor w/ MODULE_NAMES, so stepping by it visits every name once
const NAME_STRIDE = 3_079

type Random = () => number

export interface Question
{
  text: string
  answer: string
}

interface Fact
{
  question: Question
  target: string
  // same file & identifiers under legacy/, w/ almost the same value
  decoy: string
}

interface ModuleName
{
  path: string
  pascal: string
  constant: string
}

interface RenderedModule
{
  text: string
  question: Question
}

type Renderer = (
  name: ModuleName,
  random: Random,
  decoyOf?: string
) => RenderedModule

// small seeded generator (mulberry32), since Math.random cannot be seeded
function seededRandom(seed: number): Random
{
  let state = seed
  return () =>
  {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

function pick<T>(items: readonly T[], random: Random): T
{
  return items[Math.floor(random() * items.length)]!
}

// four different digits, so swapping two always gives another number
function fourDigits(random: Random): string
{
  const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9']
  let number = ''
  while (number.length < 4)
  {
    number += digits.splice(Math.floor(random() * digits.length), 1)[0]!
  }
  return number
}

function swapMiddle(number: string): string
{
  return number[0]! + number[2]! + number[1]! + number[3]!
}

function moduleName(index: number, folder = ''): ModuleName
{
  const slot = (index * NAME_STRIDE) % MODULE_NAMES
  const area = AREAS[slot % AREAS.length]!
  const noun = NOUNS[Math.floor(slot / AREAS.length) % NOUNS.length]!
  const role = ROLES[Math.floor(slot / (AREAS.length * NOUNS.length))]!
  const copy = Math.floor(index / MODULE_NAMES)
  const words = [noun, role, ...(copy > 0 ? [`v${copy + 1}`] : [])]
  return {
    path: `src/${folder}${area}/${words.join('-')}.ts`,
    pascal: words
      .map((word) => word[0]!.toUpperCase() + word.slice(1))
      .join(''),
    constant: words.join('_').toUpperCase(),
  }
}

const limitModule: Renderer = (name, random, decoyOf) =>
{
  const answer = decoyOf ? swapMiddle(decoyOf) : fourDigits(random)
  const { constant, pascal, path } = name
  return {
    text: `// limits for one ${pascal}
export const ${constant}_RETRY_LIMIT = ${answer}
export const ${constant}_RETRY_LIMIT_MS = ${fourDigits(random)}
export const ${constant}_BATCH_LIMIT = ${fourDigits(random)}

export function allows${pascal}(attempts: number, waitedMs: number): boolean
{
  if (waitedMs > ${constant}_RETRY_LIMIT_MS) return false
  return attempts < ${constant}_RETRY_LIMIT
}`,
    question: {
      text: `In ${path}, what is the value of ${constant}_RETRY_LIMIT? Reply with only the number.`,
      answer,
    },
  }
}

const portModule: Renderer = (name, random, decoyOf) =>
{
  const { constant, pascal, path } = name
  const region = pick(REGIONS, random)
  const answer = decoyOf ? swapMiddle(decoyOf) : fourDigits(random)
  const ports = REGIONS.map(
    (each) => `  ${each}: ${each === region ? answer : fourDigits(random)},`
  )
  return {
    text: `// where each region serves ${pascal}
export const ${constant}_PORTS: Record<string, number> = {
${ports.join('\n')}
}

export function portFor${pascal}(region: string): number | undefined
{
  return ${constant}_PORTS[region.toLowerCase()]
}`,
    question: {
      text: `In ${path}, which port does ${constant}_PORTS give for ${region}? Reply with only the number.`,
      answer,
    },
  }
}

const errorModule: Renderer = (name, random, decoyOf) =>
{
  const { pascal, path } = name
  const state = pick(STATES, random)
  const answer = decoyOf
    ? `E${swapMiddle(decoyOf.slice(1))}`
    : `E${fourDigits(random)}`
  const checks = STATES.map(
    (each) =>
      `  if (input.${each}) throw new Error('${each === state ? answer : `E${fourDigits(random)}`}')`
  )
  return {
    text: `// refuse any ${pascal} that cannot be opened
export function open${pascal}(input: Record<string, boolean>): string
{
${checks.join('\n')}
  return 'open'
}`,
    question: {
      text: `In ${path}, which error code does open${pascal} throw when the input is ${state}? Reply with only the code.`,
      answer,
    },
  }
}

const laneModule: Renderer = (name, random, decoyOf) =>
{
  const { constant, pascal, path } = name
  const others = COLORS.filter((color) => color !== decoyOf)
  const answer = pick(others, random)
  const spare = pick(
    others.filter((color) => color !== answer),
    random
  )
  return {
    text: `// choose a lane for ${pascal}
const ${constant}_PRIMARY_LANE = '${spare}'
const ${constant}_FALLBACK_LANE = '${answer}'

export function laneFor${pascal}(depth: number, healthy: boolean): string
{
  return healthy && depth < ${fourDigits(random)}
    ? ${constant}_PRIMARY_LANE
    : ${constant}_FALLBACK_LANE
}`,
    question: {
      text: `In ${path}, what is the value of ${constant}_FALLBACK_LANE? Reply with only the word.`,
      answer,
    },
  }
}

const RENDERERS = [limitModule, portModule, errorModule, laneModule]

function withPath(name: ModuleName, text: string): string
{
  return `// ${name.path}\n${text}\n\n`
}

function buildFacts(): Fact[]
{
  return Array.from({ length: QUESTIONS_PER_ROUND * ROUNDS }, (_, index) =>
  {
    // every round asks every kind of question
    const render = RENDERERS[Math.floor(index / ROUNDS) % RENDERERS.length]!
    const name = moduleName(index)
    const legacy = moduleName(index, 'legacy/')
    // one seed for both keeps the question's region or state the same
    const target = render(name, seededRandom(SEED + index))
    const decoy = render(
      legacy,
      seededRandom(SEED + index),
      target.question.answer
    )
    return {
      question: target.question,
      target: withPath(name, target.text),
      decoy: withPath(legacy, decoy.text),
    }
  })
}

const FACTS = buildFacts()

// questions of one round, spread evenly from the start to the end of the prompt
export function questionsFor(round: number): Question[]
{
  return factsFor(round).map((fact) => fact.question)
}

function factsFor(round: number): Fact[]
{
  return FACTS.filter((_, index) => index % ROUNDS === round)
}

// only the modules one round asks about. the id comes first so no earlier
// prompt shares a prefix w/ this one
export function shortDocument(id: string, round: number): string
{
  const facts = factsFor(round)
  return (
    header(id) +
    facts.map((fact) => fact.target).join('') +
    facts.map((fact) => fact.decoy).join('')
  )
}

// every question's modules spread through enough other modules to reach a size
export function longDocument(id: string, chars: number): string
{
  if (!Number.isFinite(chars))
    throw new RangeError('A document needs a finite size')
  const start = header(id)
  let room =
    chars -
    start.length -
    FACTS.reduce((sum, fact) => sum + fact.target.length + fact.decoy.length, 0)
  const random = seededRandom(SEED - 1)
  const others: string[] = []
  for (let index = FACTS.length; room > 0; index++)
  {
    const name = moduleName(index)
    const text = withPath(name, pick(RENDERERS, random)(name, random).text)
    others.push(text.slice(0, room))
    room -= text.length
  }

  const parts: string[] = [start]
  let used = 0
  const fillTo = (depth: number) =>
  {
    const end = Math.round(others.length * depth)
    parts.push(...others.slice(used, end))
    used = Math.max(used, end)
  }
  FACTS.forEach((fact, index) =>
  {
    fillTo((index + 0.25) / FACTS.length)
    // the older copy sits half the prompt away from the one being asked about
    parts.push(FACTS[(index + FACTS.length / 2) % FACTS.length]!.decoy)
    fillTo((index + 0.75) / FACTS.length)
    parts.push(fact.target)
  })
  fillTo(1)
  return parts.join('')
}

function header(id: string): string
{
  return `Snapshot ${id}. These are the source files of one TypeScript project. Files under src/legacy are old copies with different values.\n\n`
}

const ANSWER_WRAPPER = new Set(['`', "'", '"', '*', '_'])

// only the last line counts, so a model may think out loud before it. that line
// must be the answer alone, w/ at most backticks, quotes, bold & a period
export function isCorrect(question: Question, reply: string): boolean
{
  const line = (reply.trim().split('\n').at(-1) ?? '').trim()
  let start = 0
  let end = line.length
  while (start < end && ANSWER_WRAPPER.has(line[start]!)) start++
  while (end > start && ANSWER_WRAPPER.has(line[end - 1]!)) end--
  if (end > start && line[end - 1] === '.') end--
  while (end > start && ANSWER_WRAPPER.has(line[end - 1]!)) end--
  return line.slice(start, end).toLowerCase() === question.answer.toLowerCase()
}
