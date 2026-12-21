// tests/scripts/eval/hard-checks.ts
// hold the hard tasks' expected outputs & compare them w/ a sandboxed run

import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { tryParseJson } from '../../../src/utils/json.js'
import type {
  CheckInput,
  CheckReport,
  FeedEvent,
  LinesInput,
  MergeInput,
  PoolInput,
  PoolTrace,
  SessionInput,
  SseInput,
} from './check-child.js'
import {
  describeExit,
  runSandboxed,
  SandboxError,
  type ProcessResult,
} from './check-runner.js'
import { readFileSafe } from './grade.js'
import type { GradeResult } from './types.js'

// expected outputs are literals or come from a whole-input calculation, never
// from a task's reference fix, so preflight tests one against the other
export interface CheckCase<Input = unknown>
{
  name: string
  input: Input
  expected: unknown
}

const CHILD_SOURCE = fileURLToPath(new URL('check-child.ts', import.meta.url))

// === Seeded inputs ===

// pick integers below a bound w/ mulberry32, so every run sees the same cases
function seededPick(seed: number): (below: number) => number
{
  let state = seed
  return (below) =>
  {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    const fraction = ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
    return Math.floor(fraction * below)
  }
}

function range(count: number): number[]
{
  return Array.from({ length: count }, (_, index) => index)
}

// === Line splitter ===

// split everything seen since the last finish() at once & report what is new
function expectedLines(ops: LinesInput): string[][]
{
  let seen = ''
  let emitted = 0
  return ops.map((chunk) =>
  {
    seen += chunk ?? ''
    const parts = seen.split(/\r\n|\n|\r/)
    const rest = parts.pop()!
    if (chunk === null)
    {
      seen = ''
      emitted = 0
      return rest === '' ? [] : [rest]
    }
    const lines = parts.slice(emitted)
    emitted = parts.length
    return lines
  })
}

const LINE_CHUNKS = [
  '',
  'a',
  '\r',
  '\n',
  '\r\n',
  ' \u00e9\t',
  '\n\r',
  '\r\r',
  '\u{1f600}\u2028',
  'a\r\nb\rc\n',
]

// every ordering of three chunks, w/ empty chunks between them, twice over on
// one instance so state left behind by finish() shows up
export function lineCases(): CheckCase<LinesInput>[]
{
  return LINE_CHUNKS.map((first) =>
  {
    const input = LINE_CHUNKS.flatMap((second) =>
      LINE_CHUNKS.flatMap((third) => [first, '', second, '', third, null])
    )
    return {
      name: `chunks starting with ${JSON.stringify(first)}`,
      input,
      expected: expectedLines(input),
    }
  })
}

// === Feed merge ===

interface PlacedEvent
{
  event: FeedEvent
  feed: number
}

// sort every event at once, then keep the first of each id
function mergeAll(feeds: FeedEvent[][]): PlacedEvent[]
{
  return feeds
    .flatMap((events, feed) => events.map((event) => ({ event, feed })))
    .sort((a, b) => a.event[0] - b.event[0])
}

// reads are only forced to one count when no id repeats. a feed has given up
// each event placed so far plus one in hand, except the feed just returned
function expectedMerge(limit: number, feeds: FeedEvent[][])
{
  const placed = mergeAll(feeds)
  const total = Math.min(limit, placed.length)
  const pulledAfter = (count: number, selected: number) =>
    feeds.map((events, feed) =>
    {
      const taken = placed.slice(0, count).filter((p) => p.feed === feed).length
      return Math.min(events.length, taken + (feed === selected ? 0 : 1))
    })
  const steps = range(limit + 1).map((call) =>
  {
    if (call < total)
    {
      const { event, feed } = placed[call]!
      const pulled = pulledAfter(call + 1, feed)
      return { event, opened: feeds.length, pulled }
    }
    // past the limit nothing moves; past the last event every feed is empty
    const pulled =
      total === limit
        ? pulledAfter(total, placed[total - 1]!.feed)
        : feeds.map((events) => events.length)
    return { event: null, opened: feeds.length, pulled }
  })
  return [{ opened: 0, pulled: feeds.map(() => 0) }, ...steps]
}

function mergeCase(
  name: string,
  feeds: FeedEvent[][],
  limit: number
): CheckCase<MergeInput>
{
  return {
    name,
    input: { feeds, limit, countReads: true },
    expected: expectedMerge(limit, feeds),
  }
}

function randomFeeds(seed: number, repeatIds: boolean): FeedEvent[][]
{
  const pick = seededPick(seed)
  return range(2 + pick(5)).map((feed) =>
    range(pick(20)).map((at): FeedEvent =>
    {
      const id = repeatIds ? String(pick(8)) : `${feed}-${at}`
      return [at >> 1, id, `feed ${feed} event ${at}`]
    })
  )
}

function untouchedCase(limit: number): CheckCase<MergeInput>
{
  const idle = { opened: 0, pulled: [0] }
  return {
    name: `limit ${limit} reads nothing`,
    input: { feeds: [0], limit, countReads: true },
    expected: [idle, { event: null, ...idle }],
  }
}

function endlessCase(): CheckCase<MergeInput>
{
  const limit = 6
  // the driver counts endless feeds up in the same strides
  const feeds = [0, 1].map((feed) =>
    range(limit + 2).map((at): FeedEvent =>
    {
      const time = feed + at * 2
      return [time, String(time), `feed ${feed}`]
    })
  )
  return {
    name: 'endless feeds',
    input: { feeds: [0, 1], limit, countReads: true },
    expected: expectedMerge(limit, feeds),
  }
}

// a repeated id lets a correct solution read further ahead, so these cases
// compare only the events
function repeatedIdCases(): CheckCase<MergeInput>[]
{
  return range(60).map((seed) =>
  {
    const feeds = randomFeeds(1000 + seed, true)
    const limit = 1 + (seed % 9)
    const first = new Map<string, FeedEvent>()
    for (const { event } of mergeAll(feeds))
    {
      if (!first.has(event[1])) first.set(event[1], event)
    }
    const events = [...first.values()].slice(0, limit)
    return {
      name: `random feeds ${seed} with repeated ids`,
      input: { feeds, limit, countReads: false },
      expected: range(limit + 1).map((call) => events[call] ?? null),
    }
  })
}

export function mergeCases(): CheckCase<MergeInput>[]
{
  return [
    untouchedCase(0),
    untouchedCase(-1),
    mergeCase('no feeds', [], 3),
    mergeCase(
      'ties prefer the lower feed, then feed order',
      [
        [
          [5, 'c', 'first'],
          [5, 'd', 'second'],
        ],
        [
          [1, 'a', 'early'],
          [5, 'e', 'third'],
        ],
        [[5, 'f', 'fourth']],
      ],
      9
    ),
    endlessCase(),
    ...range(30).map((seed) =>
      mergeCase(
        `random feeds ${seed}`,
        randomFeeds(seed, false),
        1 + (seed % 9)
      )
    ),
    ...repeatedIdCases(),
  ]
}

// === SSE decoder ===

interface SseEvent
{
  type: string
  data: string
  id: string
}

// a stream written block by block, w/ the event each block completes
const SSE_BLOCKS: [text: string, event: SseEvent | null][] = [
  ['data: first\n\n', { type: 'message', data: 'first', id: '' }],
  [': keep-alive\n\n', null],
  [
    'event: delta\ndata: {"a":1}\ndata:  two\ndata:three\n\n',
    { type: 'delta', data: '{"a":1}\n two\nthree', id: '' },
  ],
  ['id: 7\nevent: no data here\n\n', null],
  [
    'data: na\u00efve \u2615 \u{1f600} \u65e5\u672c\n\n',
    {
      type: 'message',
      data: 'na\u00efve \u2615 \u{1f600} \u65e5\u672c',
      id: '7',
    },
  ],
  ['\n\n', null],
  ['data\n\n', { type: 'message', data: '', id: '7' }],
  [
    'event: x\ndata: a:b: c\nretry: 10\nunknown\n\n',
    { type: 'x', data: 'a:b: c', id: '7' },
  ],
  [
    ':note\ndata: one\n: data: hidden\ndata:\ndata: two\nid: 8\n\n',
    { type: 'message', data: 'one\n\ntwo', id: '8' },
  ],
  ['event:\ndata: untyped\n\n', { type: 'message', data: 'untyped', id: '8' }],
  ['id\ndata: cleared\n\n', { type: 'message', data: 'cleared', id: '' }],
]

// what finish() returns for each way a stream can stop
const SSE_ENDINGS: [text: string, events: SseEvent[]][] = [
  ['', []],
  ['event: end\ndata: tail', [{ type: 'end', data: 'tail', id: '' }]],
  ['id: 9\ndata: tail\n', [{ type: 'message', data: 'tail', id: '9' }]],
  ['event: no data', []],
]

function chunkCuts(length: number, seed: number): number[]
{
  // seed 0 cuts at every byte, seed 1 not at all
  if (seed === 0) return range(length + 1).slice(1)
  if (seed === 1) return [length]
  const pick = seededPick(seed)
  const cuts = range(2 + pick(30)).map(() => pick(length + 1))
  return [...cuts, length].sort((a, b) => a - b)
}

// decode the stream twice on one instance, so state that outlives finish()
// shows up. an event is due from the push that holds its block's last byte
function sseCase(
  seed: number,
  newline: string,
  [tail, last]: (typeof SSE_ENDINGS)[number]
): CheckCase<SseInput>
{
  const encode = (text: string) =>
    Buffer.from(text.replaceAll('\n', newline), 'utf-8')
  const due: { at: number; event: SseEvent }[] = []
  let length = 0
  for (const [text, event] of SSE_BLOCKS)
  {
    length += encode(text).length
    if (event) due.push({ at: length, event })
  }
  const text = SSE_BLOCKS.map(([block]) => block).join('') + tail
  const bytes = encode(text)
  const cuts = chunkCuts(bytes.length, seed)
  const starts = [0, ...cuts.slice(0, -1)]
  const pushes = cuts.map((end, index) =>
    bytes.subarray(starts[index], end).toString('base64')
  )
  const events = cuts.map((end, index) =>
    due
      .filter(({ at }) => at > starts[index]! && at <= end)
      .map(({ event }) => event)
  )
  const kind = newline === '\n' ? 'LF' : 'CRLF'
  return {
    name: `${kind} stream ending in ${JSON.stringify(tail)}, chunking ${seed}`,
    input: [...pushes, null, ...pushes, null],
    expected: [...events, last, ...events, last],
  }
}

export function sseCases(): CheckCase<SseInput>[]
{
  return ['\n', '\r\n'].flatMap((newline) =>
    range(24).map((seed) =>
      sseCase(seed, newline, SSE_ENDINGS[seed % SSE_ENDINGS.length]!)
    )
  )
}

// === Sessionizer ===

interface Session
{
  key: string
  start: number
  end: number
  count: number
}

// rebuild every session from the events accepted so far
function allSessions(accepted: SessionInput['events'], gap: number): Session[]
{
  const sessions: Session[] = []
  for (const key of new Set(accepted.map((event) => event.key)))
  {
    const times = accepted
      .filter((event) => event.key === key)
      .map((event) => event.time)
      .sort((a, b) => a - b)
    let open: Session | undefined
    for (const time of times)
    {
      if (open && time - open.end <= gap)
      {
        open.end = time
        open.count++
      }
      else
      {
        open = { key, start: time, end: time, count: 1 }
        sessions.push(open)
      }
    }
  }
  return sessions.sort((a, b) => a.start - b.start || (a.key < b.key ? -1 : 1))
}

function sessionCase(
  name: string,
  input: SessionInput
): CheckCase<SessionInput>
{
  const { gap, lateness } = input.options
  const accepted: SessionInput['events'] = []
  const reported = new Set<string>()
  let watermark = -Infinity
  let dropped = 0
  // a session is new when no earlier step already returned it
  const report = (isClosed: (session: Session) => boolean) =>
    allSessions(accepted, gap).filter((session) =>
    {
      const id = JSON.stringify(session)
      if (!isClosed(session) || reported.has(id)) return false
      reported.add(id)
      return true
    })
  const closed = input.events.map((event) =>
  {
    if (event.time < watermark)
    {
      dropped++
      return []
    }
    accepted.push(event)
    watermark = Math.max(watermark, event.time - lateness)
    return report((session) => watermark > session.end + gap)
  })
  return {
    name,
    input,
    expected: { closed, dropped, finish: report(() => true) },
  }
}

// events for one key unless a key is given
function timeline(...times: (number | [key: string, time: number])[])
{
  return times.map((entry) =>
    typeof entry === 'number'
      ? { key: 'a', time: entry }
      : { key: entry[0], time: entry[1] }
  )
}

function randomSessionCase(seed: number): CheckCase<SessionInput>
{
  const pick = seededPick(seed)
  const options = { gap: 1 + pick(8), lateness: pick(15) }
  let clock = 0
  const events = range(50).map(() =>
  {
    clock += pick(6)
    return { key: 'abc'[pick(3)]!, time: Math.max(0, clock - pick(20)) }
  })
  return sessionCase(`random events ${seed}`, { options, events })
}

export function sessionCases(): CheckCase<SessionInput>[]
{
  const options = { gap: 10, lateness: 20 }
  return [
    sessionCase('an event exactly one gap away joins', {
      options,
      events: timeline(0, 10, 21),
    }),
    sessionCase('a late arrival joins two open sessions', {
      options,
      events: timeline(0, 18, 9, 60),
    }),
    sessionCase('an earlier event moves a session start back', {
      options,
      events: timeline(30, 22, 14, 70),
    }),
    sessionCase('an event at the watermark is kept, one below is dropped', {
      options,
      events: timeline(50, 30, 29, 100),
    }),
    sessionCase('a session stays open until the watermark passes its gap', {
      options: { gap: 10, lateness: 0 },
      events: timeline(0, ['b', 10], 10, ['b', 20], ['b', 21]),
    }),
    sessionCase('another key closes sessions, ordered by start then key', {
      options,
      events: timeline(['c', 5], ['b', 5], ['a', 7], ['z', 99]),
    }),
    ...range(60).map(randomSessionCase),
  ]
}

// === Ordered pool ===

interface PoolScript
{
  input: Partial<PoolInput> & Pick<PoolInput, 'steps'>
  trace: PoolTrace[]
  // most items read but not yet returned
  peak: number
}

const waiting = (started: number): PoolTrace => ({ waiting: { started } })
const value = (item: string, index: number): PoolTrace => ({
  value: [item, index],
})

function poolCase(
  name: string,
  { input, trace, peak }: PoolScript
): CheckCase<PoolInput>
{
  return {
    name,
    input: {
      items: ['a', 'b', 'c', 'd', 'e'],
      concurrency: 2,
      signal: false,
      throwsAt: [],
      ...input,
    },
    expected: {
      trace,
      readEarly: 0,
      peak,
      readAfterFinish: 0,
      unhandledRejections: 0,
      abortListeners: 0,
    },
  }
}

function poolOrderCases(): CheckCase<PoolInput>[]
{
  return [
    poolCase('results keep input order & a finished one still holds its slot', {
      input: {
        items: ['a', 'b', 'c', 'd'],
        steps: [
          ['next'],
          ['resolve', 1],
          ['resolve', 0],
          ['next'],
          ['next'],
          ['resolve', 2],
          ['next'],
          ['resolve', 3],
          ['next'],
          ['next'],
        ],
      },
      trace: [
        waiting(2),
        waiting(2),
        value('a', 0),
        value('b', 1),
        waiting(4),
        value('c', 2),
        waiting(4),
        value('d', 3),
        'done',
        'done',
      ],
      peak: 2,
    }),
    poolCase('an endless source is read only as slots free up', {
      input: {
        items: null,
        concurrency: 3,
        steps: [
          ['next'],
          ['resolve', 2],
          ['resolve', 0],
          ['next'],
          ['resolve', 1],
          ['next'],
          ['next'],
        ],
      },
      trace: [
        waiting(3),
        waiting(3),
        value('item 0', 0),
        waiting(4),
        value('item 1', 1),
        value('item 2', 2),
        waiting(6),
      ],
      peak: 3,
    }),
    poolCase('no items', {
      input: { items: [], steps: [['next'], ['next']] },
      trace: ['done', 'done'],
      peak: 0,
    }),
    poolCase('more slots than items', {
      input: {
        items: ['a'],
        concurrency: 4,
        steps: [['next'], ['resolve', 0], ['next']],
      },
      trace: [waiting(1), value('a', 0), 'done'],
      peak: 1,
    }),
  ]
}

function poolFailureCases(): CheckCase<PoolInput>[]
{
  return [
    poolCase('a failure stops reading while earlier results come out', {
      input: {
        concurrency: 3,
        steps: [
          ['next'],
          ['reject', 2],
          ['resolve', 0],
          ['next'],
          ['resolve', 1],
          ['next'],
          ['next'],
        ],
      },
      trace: [
        waiting(3),
        waiting(3),
        value('a', 0),
        waiting(3),
        value('b', 1),
        { error: 'worker 2' },
        'done',
      ],
      peak: 3,
    }),
    poolCase('a failure does not wait for a worker that then fails too', {
      input: {
        steps: [['next'], ['reject', 0], ['next'], ['reject', 1]],
      },
      trace: [waiting(2), { error: 'worker 0' }, 'done', 'idle'],
      peak: 2,
    }),
    poolCase('a worker that throws counts as a failure', {
      input: { throwsAt: [1], steps: [['next'], ['resolve', 0], ['next']] },
      trace: [waiting(1), value('a', 0), { error: 'worker 1' }],
      peak: 2,
    }),
    poolCase('nothing starts after return()', {
      input: {
        signal: true,
        steps: [['next'], ['resolve', 0], ['return'], ['reject', 1], ['next']],
      },
      trace: [waiting(2), value('a', 0), 'idle', 'idle', 'done'],
      peak: 2,
    }),
  ]
}

function poolAbortCases(): CheckCase<PoolInput>[]
{
  const reason = { error: 'abort reason' }
  return [
    poolCase('an abort rejects the waiting call at once', {
      input: {
        signal: true,
        steps: [['next'], ['abort'], ['reject', 0], ['resolve', 1], ['next']],
      },
      trace: [waiting(2), reason, 'idle', 'idle', 'done'],
      peak: 2,
    }),
    poolCase('an abort between calls rejects the next one', {
      input: {
        signal: true,
        steps: [
          ['next'],
          ['resolve', 1],
          ['resolve', 0],
          ['abort'],
          ['next'],
          ['next'],
        ],
      },
      trace: [waiting(2), waiting(2), value('a', 0), 'idle', reason, 'done'],
      peak: 2,
    }),
    poolCase('an already aborted signal reads nothing', {
      input: { signal: true, steps: [['abort'], ['next'], ['next']] },
      trace: ['idle', reason, 'done'],
      peak: 0,
    }),
    poolCase('no abort listener is left once every result is out', {
      input: {
        items: ['a'],
        signal: true,
        steps: [['next'], ['resolve', 0], ['next']],
      },
      trace: [waiting(1), value('a', 0), 'done'],
      peak: 1,
    }),
  ]
}

export function poolCases(): CheckCase<PoolInput>[]
{
  return [...poolOrderCases(), ...poolFailureCases(), ...poolAbortCases()]
}

// === Grading ===

export interface ModuleCheck
{
  // file the agent was asked to write
  module: string
  driver: CheckInput['driver']
  cases: () => CheckCase[]
}

// arrays count, since a report path can go through one
function isObject(value: unknown): value is Record<string, unknown>
{
  return typeof value === 'object' && value !== null
}

function brief(value: unknown): string
{
  const text = JSON.stringify(value) ?? 'nothing'
  return text.length > 160 ? `${text.slice(0, 160)}...` : text
}

// outputs can be long, so follow the path to the first value that differs
function describeMismatch(
  expected: unknown,
  got: unknown,
  path: string[] = []
): string
{
  if (isObject(expected) && isObject(got))
  {
    const key = Object.keys(expected).find(
      (key) => !isDeepStrictEqual(expected[key], got[key])
    )
    if (key !== undefined)
    {
      return describeMismatch(expected[key], got[key], [...path, key])
    }
  }
  return `${path.join('.') || 'output'} should be ${brief(expected)}, got ${brief(got)}`
}

// compare case by case & name the first one that is wrong
function compareReport(
  check: ModuleCheck,
  cases: CheckCase[],
  result: ProcessResult
): GradeResult
{
  const [ready, ...lines] = result.report.split('\n')
  if (ready !== '"ready"')
  {
    throw new SandboxError(
      `the check driver ${describeExit(result)}: ${result.stderr.trim().slice(0, 300)}`
    )
  }
  for (const [index, { name, expected }] of cases.entries())
  {
    // a kill can cut the last line short, which reads as no result
    const parsed = tryParseJson(lines[index] ?? '')
    const report = isObject(parsed) ? (parsed as CheckReport) : null
    const fail = (why: string) => ({
      passed: false,
      detail: `${check.module}, ${name}: ${why}`,
    })
    if (!report) return fail(`no result, the check ${describeExit(result)}`)
    if ('loadError' in report)
    {
      return {
        passed: false,
        detail: `${check.module} did not load: ${brief(report.loadError)}`,
      }
    }
    if ('error' in report) return fail(`threw ${brief(report.error)}`)
    if (!isDeepStrictEqual(report.output, expected))
    {
      return fail(describeMismatch(expected, report.output))
    }
  }
  return { passed: true, detail: `${cases.length} hidden cases passed` }
}

// copy the agent's module next to the driver & the inputs, away from the
// workspace, then compare in this process so expected outputs never leave it
export async function gradeModule(
  dir: string,
  check: ModuleCheck
): Promise<GradeResult>
{
  const source = await readFileSafe(dir, check.module)
  if (source === null)
  {
    return { passed: false, detail: `${check.module} is missing` }
  }
  const cases = check.cases()
  const input: CheckInput = {
    driver: check.driver,
    module: check.module,
    inputs: cases.map((each) => each.input),
  }
  const staging = await mkdtemp(join(tmpdir(), 'coral-staging-'))
  try
  {
    await writeFile(join(staging, check.module), source)
    await writeFile(join(staging, 'input.json'), JSON.stringify(input))
    await copyFile(CHILD_SOURCE, join(staging, 'check-child.mts'))
    const result = await runSandboxed(staging, ['check-child.mts'])
    return compareReport(check, cases, result)
  }
  finally
  {
    await rm(staging, { recursive: true, force: true })
  }
}
