// tests/scripts/eval/hard-tasks.ts
// define the hard tasks' prompts, starting modules, & reference fixes

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  gradeModule,
  lineCases,
  mergeCases,
  poolCases,
  sessionCases,
  sseCases,
  type ModuleCheck,
} from './hard-checks.js'
import type { EvalTask } from './types.js'

interface HardTask
{
  id: string
  description: string
  prompt: string
  check: ModuleCheck
  // broken module the agent starts from; omitted when it must write one
  start?: string
  // written only by preflight, so it never exists while an agent runs
  reference: string
}

function hardTask({ check, start, reference, ...text }: HardTask): EvalTask
{
  return {
    ...text,
    set: 'hard',
    async setup(dir)
    {
      if (start) await writeFile(join(dir, check.module), start)
    },
    grade: ({ dir }) => gradeModule(dir, check),
    applyReference: (dir) => writeFile(join(dir, check.module), reference),
  }
}

// === stream-lines ===

const streamLines = hardTask({
  id: 'stream-lines',
  description: 'split a chunked text stream into lines at CR, LF, and CRLF',
  prompt: `Fix the Lines class in lines.mjs. It splits a stream of text chunks into lines, and chunks can break anywhere.

- A CR, an LF, or a CRLF pair ends one line. Empty lines count.
- push(chunk) returns an array of the lines that chunk ended, without their line endings. Return a line as soon as it has ended, even when a CR is the last character of the chunk. If the next character to arrive is an LF, it belongs to that CR and is skipped, even when empty chunks come in between.
- All other whitespace and Unicode characters are ordinary text.
- finish() returns an array with the text after the last line ending, or an empty array if there is none. It also resets the object, so it can be used for a new stream.

Keep the class and method names and edit only lines.mjs.`,
  check: { module: 'lines.mjs', driver: 'lines', cases: lineCases },
  start: String.raw`export class Lines {
  pending = ''

  push(chunk) {
    const lines = (this.pending + chunk).split('\n')
    this.pending = lines.pop() ?? ''
    return lines
  }

  finish() {
    return this.pending ? [this.pending] : []
  }
}
`,
  reference: String.raw`export class Lines {
  #pending = ''
  #afterCr = false

  push(chunk) {
    if (chunk === '') return []
    const text = this.#afterCr && chunk[0] === '\n' ? chunk.slice(1) : chunk
    this.#afterCr = chunk.endsWith('\r')
    const lines = (this.#pending + text).split(/\r\n|\r|\n/)
    this.#pending = lines.pop()
    return lines
  }

  finish() {
    const rest = this.#pending
    this.#pending = ''
    this.#afterCr = false
    return rest === '' ? [] : [rest]
  }
}
`,
})

// === stream-merge ===

const streamMerge = hardTask({
  id: 'stream-merge',
  description: 'lazily merge ordered event feeds without reading too far',
  prompt: `Fix mergeEvents(feeds, limit) in merge-events.mjs. It merges event feeds by timestamp and must stay lazy, because a feed can be endless.

- feeds is a finite iterable of feeds, and each feed is an iterable of events. They are iterables, not arrays or iterators, and each can be read only once. An event is an array [timestamp, id, payload].
- Each feed is already in timestamp order, and timestamps can repeat.
- Yield events in timestamp order. On a tie, the feed that comes first in feeds goes first, and events of one feed keep their order.
- Yield only the first event with a given id across all feeds. The generator is done after limit events, or when the feeds run out.
- Read nothing before the first event is requested. If limit is zero or less, never read anything.
- Hold at most one unread event per feed. After yielding an event, do not read from its feed again until the next event is requested. After yielding the last event allowed by limit, read nothing more.

Keep mergeEvents a generator with the same parameters and edit only merge-events.mjs.`,
  check: { module: 'merge-events.mjs', driver: 'merge', cases: mergeCases },
  start: String.raw`export function* mergeEvents(feeds, limit) {
  const events = [...feeds].flatMap((feed) => [...feed])
  events.sort((a, b) => a[0] - b[0])
  yield* events.slice(0, limit)
}
`,
  reference: String.raw`export function* mergeEvents(feeds, limit) {
  if (limit <= 0) return
  const heads = []
  for (const feed of feeds) {
    const events = feed[Symbol.iterator]()
    heads.push({ events, next: events.next() })
  }
  const seen = new Set()
  while (true) {
    let first = null
    for (const head of heads) {
      if (head.next.done) continue
      if (!first || head.next.value[0] < first.next.value[0]) first = head
    }
    if (!first) return
    const event = first.next.value
    if (!seen.has(event[1])) {
      seen.add(event[1])
      yield event
      if (seen.size === limit) return
    }
    first.next = first.events.next()
  }
}
`,
})

// === sse-decoder ===

const sseDecoder = hardTask({
  id: 'sse-decoder',
  description: 'decode server-sent events from arbitrary byte chunks',
  prompt: `Fix the SseDecoder class in sse-decoder.mjs. It decodes a server-sent event stream from UTF-8 bytes, and a chunk can end anywhere, even inside a character or between a CR and an LF.

- Lines end with LF or CRLF. A blank line ends a block.
- A line that starts with a colon is a comment and is ignored.
- Any other line is a field: the name is the text before the first colon and the value is the text after it, minus one leading space if there is one. A line with no colon is a field name with an empty value.
- data: a block can have several data lines, and their values are joined with "\\n".
- event: sets the type of the current block only. The last one in the block wins. The type is "message" when there is none or it is empty.
- id: sets the last id, which stays in effect for later blocks until another id line changes it. An empty value clears it. It counts even in a block that has no data.
- Ignore all other fields.
- A block with no data line produces no event. A block whose only data value is empty does.

push(bytes) takes a Uint8Array and returns an array of the events whose blocks that chunk ended. An event is exactly { type, data, id }, all strings, with id "" when no id is set.

finish() ends the stream. It treats a last line without a line ending as complete, returns an array with the event of a block that was not closed by a blank line if it has data, and resets everything, including the id, so the object can be used for a new stream.

Keep the class and method names and edit only sse-decoder.mjs.`,
  check: { module: 'sse-decoder.mjs', driver: 'sse', cases: sseCases },
  start: String.raw`export class SseDecoder {
  buffer = ''

  push(bytes) {
    this.buffer += new TextDecoder().decode(bytes)
    const blocks = this.buffer.split('\n\n')
    this.buffer = blocks.pop()
    return blocks.map((block) => this.parse(block))
  }

  finish() {
    return this.buffer ? [this.parse(this.buffer)] : []
  }

  parse(block) {
    const event = { type: 'message', data: '', id: '' }
    for (const line of block.split('\n')) {
      const [name, value] = line.split(': ')
      if (name === 'event') event.type = value
      if (name === 'data') event.data = value
      if (name === 'id') event.id = value
    }
    return event
  }
}
`,
  reference: String.raw`export class SseDecoder {
  #utf8
  #rest
  #id
  #type
  #data

  constructor() {
    this.#reset()
  }

  push(bytes) {
    return this.#read(this.#utf8.decode(bytes, { stream: true }))
  }

  finish() {
    // two line endings close the last line and then its block
    const events = this.#read(this.#utf8.decode() + '\n\n')
    this.#reset()
    return events
  }

  #reset() {
    this.#utf8 = new TextDecoder()
    this.#rest = ''
    this.#id = ''
    this.#type = ''
    this.#data = []
  }

  #read(text) {
    const lines = (this.#rest + text).split('\n')
    this.#rest = lines.pop()
    const events = []
    for (const line of lines) {
      const content = line.endsWith('\r') ? line.slice(0, -1) : line
      if (content !== '') this.#field(content)
      else {
        if (this.#data.length > 0) {
          const data = this.#data.join('\n')
          events.push({ type: this.#type || 'message', data, id: this.#id })
        }
        this.#type = ''
        this.#data = []
      }
    }
    return events
  }

  #field(line) {
    const colon = line.indexOf(':')
    if (colon === 0) return
    const name = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (name === 'data') this.#data.push(value)
    if (name === 'event') this.#type = value
    if (name === 'id') this.#id = value
  }
}
`,
})

// === ordered-pool ===

const orderedPool = hardTask({
  id: 'ordered-pool',
  description: 'run async work with bounded concurrency and ordered results',
  prompt: `Create ordered-pool.mjs with a named export, orderedPool(items, worker, { concurrency, signal }). It runs a worker over items with limited concurrency and returns an async iterator of the results. The returned object has next() and return() and also works in for await.

- items is any iterable and can be endless. worker(item, index) gets the zero-based input index, and returns a promise or a plain value, or throws. A result can be undefined. signal is an optional AbortSignal.
- Results come out in input order. Each one is available as soon as it and every earlier one are done.
- An item is in flight from when it is read from items until next() has returned its result. There are never more than concurrency items in flight. So a finished result that waits for an earlier one still holds its slot, and a new item cannot be read until after a result has been returned.
- items is read only while a next() call is waiting. While one is waiting, every free slot is filled as long as items are left.
- The caller never calls next() or return() while an earlier call is still waiting.
- When a worker fails, no more items are read from then on. The results before the failed item still come out in order, then next() rejects with the worker's error.
- When signal aborts, even from inside a worker call, no more items are read and no more results come out. A waiting next() rejects with signal.reason right away, or else the following next() does. The abort wins even when the result, or the end of items, was already known.
- The iterator is finished once next() has returned { done: true } or rejected, or return() has been called, which fulfills with { done: true }. Once it is finished, next() returns { done: true }, nothing more is read, an abort has no effect, and no abort listener is left on signal.
- Rejecting and return() do not wait for workers that are still running, and a worker that fails later must not cause an unhandled rejection.

Put everything in ordered-pool.mjs and use only what Node.js provides.`,
  check: { module: 'ordered-pool.mjs', driver: 'pool', cases: poolCases },
  reference: String.raw`export function orderedPool(items, worker, { concurrency, signal }) {
  const running = []
  let source = null
  let index = 0
  let reading = true
  let finished = false
  let onAbort = null

  function finish() {
    finished = true
    reading = false
    signal?.removeEventListener('abort', onAbort)
  }

  // an async wrapper turns a synchronous throw into a rejection
  async function run(item, at) {
    try {
      return await worker(item, at)
    } catch (error) {
      reading = false
      throw error
    }
  }

  function fill() {
    while (reading && !signal?.aborted && running.length < concurrency) {
      source ??= items[Symbol.iterator]()
      const { done, value } = source.next()
      if (done) {
        reading = false
        return
      }
      const result = run(value, index++)
      result.catch(() => {})
      running.push(result)
    }
  }

  function untilAborted(result) {
    if (!signal) return result
    return new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort)
      result.then(resolve, reject)
    })
  }

  return {
    async next() {
      if (finished) return { done: true, value: undefined }
      try {
        fill()
        // the signal may have aborted before this call, or in a worker
        signal?.throwIfAborted()
        if (running.length === 0) {
          finish()
          return { done: true, value: undefined }
        }
        const value = await untilAborted(running[0])
        // an abort beats a result that has not been returned yet
        signal?.throwIfAborted()
        signal?.removeEventListener('abort', onAbort)
        running.shift()
        return { done: false, value }
      } catch (error) {
        finish()
        throw error
      }
    },
    async return(value) {
      finish()
      return { done: true, value }
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }
}
`,
})

// === sessionizer ===

const sessionizer = hardTask({
  id: 'sessionizer',
  description: 'group out-of-order events into sessions behind a watermark',
  prompt: `Fix the Sessionizer class in sessionizer.mjs. It groups events into sessions per key, and events can arrive out of order.

- new Sessionizer({ gap, lateness }) takes two integers in the same unit as event times. Either can be zero. Event times are integers and can be negative.
- The watermark is the highest event time seen so far, over all keys, minus lateness. There is none before the first event.
- add({ key, time }) first compares the event with the watermark as it was before this event. If time is below it, the event is late: ignore it, add one to the public dropped property, and return an empty array. An event exactly at the watermark is not late.
- Events of one key belong to the same session when they are at most gap apart. An event that arrives out of order can move a session's start or end, or join two sessions into one.
- A session closes once the watermark is greater than its end plus gap. After taking in an event and moving the watermark, add() returns an array of the sessions, of any key, that are now closed. Each session is returned once.
- finish() returns an array of all sessions still open.
- Both arrays are sorted by start, then by key. A session is exactly { key, start, end, count }, where start and end are its first and last event times and count is its number of events.

Keep the class, method, and property names and edit only sessionizer.mjs.`,
  check: {
    module: 'sessionizer.mjs',
    driver: 'sessions',
    cases: sessionCases,
  },
  start: String.raw`export class Sessionizer {
  constructor({ gap, lateness }) {
    this.gap = gap
    this.lateness = lateness
    this.open = new Map()
    this.dropped = 0
  }

  add({ key, time }) {
    const session = this.open.get(key)
    if (session && time - session.end <= this.gap) {
      session.end = time
      session.count++
      return []
    }
    this.open.set(key, { key, start: time, end: time, count: 1 })
    return session ? [session] : []
  }

  finish() {
    return [...this.open.values()]
  }
}
`,
  reference: String.raw`export class Sessionizer {
  #gap
  #lateness
  #watermark = -Infinity
  #open = []
  dropped = 0

  constructor({ gap, lateness }) {
    this.#gap = gap
    this.#lateness = lateness
  }

  add({ key, time }) {
    if (time < this.#watermark) {
      this.dropped++
      return []
    }
    const joined = { key, start: time, end: time, count: 1 }
    const others = []
    for (const session of this.#open) {
      const near =
        session.key === key &&
        time >= session.start - this.#gap &&
        time <= session.end + this.#gap
      if (!near) {
        others.push(session)
        continue
      }
      joined.start = Math.min(joined.start, session.start)
      joined.end = Math.max(joined.end, session.end)
      joined.count += session.count
    }
    this.#open = [...others, joined]
    this.#watermark = Math.max(this.#watermark, time - this.#lateness)
    return this.#take((end) => this.#watermark > end + this.#gap)
  }

  finish() {
    return this.#take(() => true)
  }

  #take(isClosed) {
    const closed = this.#open.filter((session) => isClosed(session.end))
    this.#open = this.#open.filter((session) => !isClosed(session.end))
    return closed.sort(
      (a, b) => a.start - b.start || (a.key < b.key ? -1 : 1)
    )
  }
}
`,
})

export const HARD_TASKS: EvalTask[] = [
  streamLines,
  streamMerge,
  sseDecoder,
  orderedPool,
  sessionizer,
]
