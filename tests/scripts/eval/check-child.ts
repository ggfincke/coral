// tests/scripts/eval/check-child.ts
// drive a candidate module inside the sandbox & report what it did

import { getEventListeners } from 'node:events'
import { readFileSync, writeSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'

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
  // wait for return() to settle & record it
  | ['return']
  | ['abort']
  | ['resolve', index: number]
  | ['reject', index: number]
  // both before the pool can act on either
  | ['resolve & abort', index: number]
  // wait until this many workers have been called
  | ['started', count: number]
  // wait for the open next() call to settle & record it
  | ['result']
  // record that the open call has not settled
  | ['waiting']

export interface PoolInput
{
  // null is an endless source
  items: string[] | null
  concurrency: number
  signal: boolean
  // call the iterator for await would use instead of the returned object
  forAwait: boolean
  // workers by index that do more than return a promise a step settles
  workers: Record<number, 'throws' | 'plain' | 'undefined' | 'aborts'>
  steps: PoolStep[]
}

// what a next() or return() call has done. json has no undefined, so an
// undefined value has its own name
export type PoolTrace =
  { value: unknown } | { error: string } | 'undefined' | 'done' | 'waiting'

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

// hide a generator's own next(), so a candidate can only rely on what an
// iterable promises. it reads once: asking again gives the same iterator
function onlyIterable<T>(source: Iterator<T>): Iterable<T>
{
  const iterator: IterableIterator<T> = {
    next: () => source.next(),
    [Symbol.iterator]: () => iterator,
  }
  return { [Symbol.iterator]: () => iterator }
}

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
      yield onlyIterable(openFeed(feed, index))
    }
  }

  const events = mergeEvents(onlyIterable(openFeeds()), limit)[
    Symbol.iterator
  ]()
  const trace: unknown[] = countReads ? [{ opened, pulled: [...pulled] }] : []
  // one call past the limit, which must report the end
  for (let call = 0; call <= Math.max(limit, 0); call++)
  {
    const { done, value } = events.next()
    const result = done ? { done: true } : { event: value ?? null }
    trace.push(countReads ? { ...result, opened, pulled: [...pulled] } : result)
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

let unhandledRejections = 0

// give a wrong pool the chance to act too early. a correct one is never judged
// on what it has not done yet, so no correct verdict depends on this
async function turns(): Promise<void>
{
  for (let turn = 0; turn < 5; turn++) await setImmediate()
}

type OrderedPool = (
  items: Iterable<string>,
  worker: (item: string, index: number) => unknown,
  options: { concurrency: number; signal?: AbortSignal }
) => AsyncIterableIterator<unknown>

function describeResult({ done, value }: IteratorResult<unknown>): PoolTrace
{
  if (done) return 'done'
  return value === undefined ? 'undefined' : { value }
}

// hand-cranked source & worker for one pool. a step settles workers or waits
// for the pool to do something, so no check depends on a clock
class PoolRig
{
  readonly trace: PoolTrace[] = []
  readonly violations = new Set<string>()
  readonly controller = new AbortController()
  // what the last next() call settled to; null while it waits
  private call: PoolTrace | null = 'done'
  // nothing may be read once a worker failed, signal aborted, or the pool ended
  private failed = false
  private stopped = false
  private read = 0
  private returned = 0
  private started = 0
  private wake = (): void =>
  {}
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
    const results = orderedPool(
      onlyIterable(this.items()),
      (item, index) => this.work(item, index),
      input.signal ? { concurrency, signal } : { concurrency }
    )
    this.results = input.forAwait ? results[Symbol.asyncIterator]() : results
  }

  async act(step: PoolStep): Promise<void>
  {
    await this.perform(step)
    await turns()
    // by now a pool has heard of a failure, so it has no excuse to read on
    this.stopped ||= this.failed
  }

  private async perform([action, at]: PoolStep): Promise<void>
  {
    switch (action)
    {
      case 'next':
        return this.next()
      case 'return':
        return this.return()
      case 'abort':
        return this.abort()
      case 'resolve':
        return this.resolve(at)
      case 'reject':
        return this.workerAt(at).settled.reject(this.failure(at))
      case 'resolve & abort':
        this.resolve(at)
        return this.abort()
      case 'started':
        return this.until(`worker ${at - 1} to start`, () => this.started >= at)
      case 'waiting':
        this.trace.push(this.call ?? 'waiting')
        return
      case 'result':
        await this.until('next() to settle', () => this.call !== null)
        this.trace.push(this.call!)
    }
  }

  // wait for something only the candidate can bring about. an event loop that
  // runs dry first means it never will, which takes no clock to notice
  private async until(what: string, ready: () => boolean): Promise<void>
  {
    while (!ready())
    {
      await new Promise<void>((resolve, reject) =>
      {
        const stuck = () => reject(new Error(`stuck waiting for ${what}`))
        process.once('beforeExit', stuck)
        this.wake = () =>
        {
          process.off('beforeExit', stuck)
          resolve()
        }
      })
    }
  }

  // check every read as it happens, so a brief excess is not missed
  private *items(): Generator<string>
  {
    const { items, concurrency } = this.input
    while (items === null || this.read < items.length)
    {
      if (this.call !== null)
      {
        this.violations.add('items read while no next() call was waiting')
      }
      if (this.stopped) this.violations.add('items read after the pool stopped')
      const at = this.read++
      if (this.read - this.returned > concurrency)
      {
        this.violations.add('more items in flight than concurrency allows')
      }
      if (at > READ_LIMIT) throw new Error('read too far into items')
      yield items === null ? `item ${at}` : items[at]!
    }
  }

  private work(item: string, index: number): unknown
  {
    this.started++
    this.wake()
    const kind = this.input.workers[index]
    if (kind === 'throws') throw this.failure(index)
    if (kind === 'plain') return [item, index]
    if (kind === 'undefined') return undefined
    if (kind === 'aborts') this.abort()
    const settled = Promise.withResolvers<unknown>()
    this.workers.set(index, { item, settled })
    return settled.promise
  }

  private workerAt(index: number)
  {
    const worker = this.workers.get(index)
    if (!worker) throw new Error(`worker ${index} never started`)
    return worker
  }

  private resolve(index: number): void
  {
    const { item, settled } = this.workerAt(index)
    settled.resolve([item, index])
  }

  private next(): void
  {
    this.call = null
    const settle = (trace: PoolTrace) =>
    {
      this.call = trace
      this.wake()
    }
    this.results.next().then(
      (result) =>
      {
        if (result.done) this.stopped = true
        else this.returned++
        settle(describeResult(result))
      },
      (error: unknown) =>
      {
        this.stopped = true
        settle(this.describeError(error))
      }
    )
  }

  private async return(): Promise<void>
  {
    this.stopped = true
    let settled: PoolTrace | null = null
    const settle = (trace: PoolTrace) =>
    {
      settled = trace
      this.wake()
    }
    this.results.return!()
      .then(describeResult)
      .then(settle, (error: unknown) => settle(this.describeError(error)))
    await this.until('return() to settle', () => settled !== null)
    this.trace.push(settled!)
  }

  private abort(): void
  {
    this.stopped = true
    this.controller.abort(this.namedError('abort reason'))
  }

  private failure(index: number): Error
  {
    this.failed = true
    return this.namedError(`worker ${index}`)
  }

  private describeError(error: unknown): PoolTrace
  {
    return { error: this.errors.get(error) ?? `other: ${String(error)}` }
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
  await turns()
  for (const step of input.steps) await rig.act(step)
  return {
    trace: rig.trace,
    violations: [...rig.violations],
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
