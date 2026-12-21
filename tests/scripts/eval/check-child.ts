// tests/scripts/eval/check-child.ts
// drive a candidate module inside the sandbox & report what it did

import { getEventListeners } from 'node:events'
import { readFileSync, writeSync } from 'node:fs'
import { setImmediate, setTimeout } from 'node:timers/promises'

// this file is copied into the sandbox & run by node itself, so it may only
// use erasable types and node builtins. it never sees an expected output

export type FeedEvent = [time: number, id: string, payload: string]

// null calls finish(); a string is one chunk
export type LinesInput = (string | null)[]

export interface MergeInput
{
  // a number is an endless feed that counts up from it
  feeds: (FeedEvent[] | number)[]
  limit: number
  // report how far each feed was read, not only the events
  countReads: boolean
}

// null calls finish(); a string is one base64 chunk
export type SseInput = (string | null)[]

export interface SessionInput
{
  options: { gap: number; lateness: number }
  events: { key: string; time: number }[]
}

export type PoolStep =
  | ['next']
  | ['return']
  | ['abort']
  | ['resolve', index: number]
  | ['reject', index: number]

export interface PoolInput
{
  // null is an endless source
  items: string[] | null
  concurrency: number
  signal: boolean
  // indexes whose worker throws before returning a promise
  throwsAt: number[]
  steps: PoolStep[]
}

// what one next() call has done by the end of a step
export type PoolTrace =
  | { waiting: { started: number } }
  | { value: unknown }
  | { error: string }
  | 'done'
  | 'idle'

export interface CheckInput
{
  driver: keyof typeof DRIVERS
  module: string
  inputs: unknown[]
}

// one line of the report; the first line is the string 'ready'
export type CheckReport =
  { output: unknown } | { error: string } | { loadError: string }

type Candidate = Record<string, unknown>

// far past anything a correct solution reads from an endless source
const READ_LIMIT = 500

function driveLines(candidate: Candidate, ops: LinesInput): unknown
{
  const Lines = candidate.Lines as new () => {
    push(chunk: string): string[]
    finish(): string[]
  }
  const lines = new Lines()
  return ops.map((chunk) =>
    chunk === null ? lines.finish() : lines.push(chunk)
  )
}

function driveMerge(
  candidate: Candidate,
  { feeds, limit, countReads }: MergeInput
): unknown
{
  const mergeEvents = candidate.mergeEvents as (
    feeds: Iterable<Iterable<FeedEvent>>,
    limit: number
  ) => Iterable<FeedEvent>
  let opened = 0
  const pulled = feeds.map(() => 0)
  function* openFeed(
    feed: FeedEvent[] | number,
    index: number
  ): Generator<FeedEvent>
  {
    const endless = typeof feed === 'number'
    while (endless || pulled[index]! < feed.length)
    {
      const at = pulled[index]!++
      if (at > READ_LIMIT) throw new Error('read too far into a feed')
      if (!endless) yield feed[at]!
      else
      {
        const time = feed + at * feeds.length
        yield [time, String(time), `feed ${index}`]
      }
    }
  }
  function* openFeeds(): Generator<Iterable<FeedEvent>>
  {
    for (const [index, feed] of feeds.entries())
    {
      opened++
      yield openFeed(feed, index)
    }
  }

  const events = mergeEvents(openFeeds(), limit)[Symbol.iterator]()
  const trace: unknown[] = countReads ? [{ opened, pulled: [...pulled] }] : []
  // one call past the limit, which must report the end
  for (let call = 0; call <= Math.max(limit, 0); call++)
  {
    const { done, value } = events.next()
    const event = done ? null : value
    trace.push(countReads ? { event, opened, pulled: [...pulled] } : event)
  }
  return trace
}

function driveSse(candidate: Candidate, ops: SseInput): unknown
{
  const SseDecoder = candidate.SseDecoder as new () => {
    push(bytes: Uint8Array): unknown[]
    finish(): unknown[]
  }
  const decoder = new SseDecoder()
  return ops.map((chunk) =>
    chunk === null
      ? decoder.finish()
      : decoder.push(new Uint8Array(Buffer.from(chunk, 'base64')))
  )
}

function driveSessions(
  candidate: Candidate,
  { options, events }: SessionInput
): unknown
{
  const Sessionizer = candidate.Sessionizer as new (
    options: SessionInput['options']
  ) => {
    add(event: { key: string; time: number }): unknown[]
    finish(): unknown[]
    dropped: number
  }
  const sessionizer = new Sessionizer(options)
  const closed = events.map((event) => sessionizer.add(event))
  return { closed, dropped: sessionizer.dropped, finish: sessionizer.finish() }
}

// let every promise callback, and a zero timer if the candidate uses one, run
async function settle(): Promise<void>
{
  await setTimeout(2)
  for (let turn = 0; turn < 3; turn++) await setImmediate()
}

let unhandledRejections = 0

type OrderedPool = (
  items: Iterable<string>,
  worker: (item: string, index: number) => Promise<unknown>,
  options: { concurrency: number; signal?: AbortSignal }
) => AsyncIterable<unknown>

// hand-cranked source & worker for one pool: each worker call waits until a
// step settles it, so no check depends on timing
class PoolRig
{
  read = 0
  // items read before the pool finished; null while it still runs
  readAtFinish: number | null = null
  readonly controller = new AbortController()
  // the open next() call: undefined when there is none, null while it waits
  private call: PoolTrace | null | undefined
  private returned = 0
  private readonly workers = new Map<
    number,
    { item: string; settled: PromiseWithResolvers<unknown> }
  >()
  private readonly errors = new Map<unknown, string>()
  private readonly results: AsyncIterator<unknown>
  private readonly input: PoolInput

  constructor(orderedPool: OrderedPool, input: PoolInput)
  {
    this.input = input
    const { signal } = this.controller
    const { concurrency } = input
    this.results = orderedPool(
      this.items(),
      (item, index) => this.work(item, index),
      input.signal ? { concurrency, signal } : { concurrency }
    )[Symbol.asyncIterator]()
  }

  get inFlight(): number
  {
    return this.read - this.returned
  }

  async act([action, index]: PoolStep): Promise<void>
  {
    if (action === 'next') this.next()
    else if (action === 'abort')
    {
      this.controller.abort(this.namedError('abort reason'))
    }
    else if (action === 'return')
    {
      await this.results.return?.()
      this.finish()
    }
    else
    {
      const started = this.workers.get(index)
      if (!started) throw new Error(`worker ${index} never started`)
      const { item, settled } = started
      if (action === 'resolve') settled.resolve([item, index])
      else settled.reject(this.namedError(`worker ${index}`))
    }
  }

  // what the open call has done so far; a settled call is reported once
  trace(): PoolTrace
  {
    if (this.call === null) return { waiting: { started: this.workers.size } }
    const settled = this.call ?? 'idle'
    this.call = undefined
    return settled
  }

  private *items(): Generator<string>
  {
    const { items } = this.input
    while (items === null || this.read < items.length)
    {
      const at = this.read++
      if (at > READ_LIMIT) throw new Error('read too far into items')
      yield items === null ? `item ${at}` : items[at]!
    }
  }

  private work(item: string, index: number): Promise<unknown>
  {
    if (this.input.throwsAt.includes(index))
    {
      throw this.namedError(`worker ${index}`)
    }
    const settled = Promise.withResolvers<unknown>()
    this.workers.set(index, { item, settled })
    return settled.promise
  }

  private next(): void
  {
    this.call = null
    this.results.next().then(
      ({ done, value }) =>
      {
        this.call = done ? 'done' : { value }
        if (done) this.finish()
        else this.returned++
      },
      (error: unknown) =>
      {
        const name = this.errors.get(error) ?? `other: ${String(error)}`
        this.call = { error: name }
        this.finish()
      }
    )
  }

  private finish(): void
  {
    this.readAtFinish ??= this.read
  }

  // the check compares names, since an error object cannot leave the sandbox
  private namedError(name: string): Error
  {
    const error = new Error(name)
    this.errors.set(error, name)
    return error
  }
}

async function drivePool(
  candidate: Candidate,
  input: PoolInput
): Promise<unknown>
{
  const unhandledBefore = unhandledRejections
  const rig = new PoolRig(candidate.orderedPool as OrderedPool, input)
  await settle()
  const readEarly = rig.read

  const trace: PoolTrace[] = []
  let peak = 0
  for (const step of input.steps)
  {
    await rig.act(step)
    await settle()
    peak = Math.max(peak, rig.inFlight)
    trace.push(rig.trace())
  }
  return {
    trace,
    readEarly,
    peak,
    readAfterFinish: rig.read - (rig.readAtFinish ?? rig.read),
    unhandledRejections: unhandledRejections - unhandledBefore,
    abortListeners: getEventListeners(rig.controller.signal, 'abort').length,
  }
}

const DRIVERS = {
  lines: driveLines,
  merge: driveMerge,
  sse: driveSse,
  sessions: driveSessions,
  pool: drivePool,
}

function report(line: CheckReport | 'ready'): void
{
  writeSync(3, `${JSON.stringify(line)}\n`)
}

async function main(): Promise<void>
{
  const input = JSON.parse(readFileSync('input.json', 'utf-8')) as CheckInput
  const drive = DRIVERS[input.driver] as (
    candidate: Candidate,
    input: unknown
  ) => unknown
  // only the pool promises anything about these, so elsewhere they are ignored
  process.on('unhandledRejection', () => unhandledRejections++)
  report('ready')

  let candidate: Candidate
  try
  {
    candidate = await import(new URL(input.module, import.meta.url).href)
  }
  catch (err)
  {
    report({ loadError: String(err) })
    return
  }
  for (const each of input.inputs)
  {
    try
    {
      report({ output: await drive(candidate, each) })
    }
    catch (err)
    {
      report({ error: String(err) })
    }
  }
}

await main()
// a timer the candidate left behind must not hold the check open
process.exit(0)
