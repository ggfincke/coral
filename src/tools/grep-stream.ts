// src/tools/grep-stream.ts
// keep a byte window around the first match on each ripgrep line

import { StringDecoder } from 'node:string_decoder'

const WINDOW_BYTES = 2000
const MAX_PATH_BYTES = 64 * 1024
// rg prints decimal u64 fields
const MAX_NUMBER_BYTES = 20

/** Keeps the last window before a fixed stop, or before EOF for a missing column. */
class MatchWindow
{
  private readonly bytes = Buffer.alloc(WINDOW_BYTES)
  private stop = Infinity
  private length = 0

  reset(column?: number): void
  {
    this.length = 0
    // rg columns are one-based byte offsets. a short suffix shifts the
    // window back automatically, since only bytes actually seen count
    this.stop =
      column === undefined
        ? Infinity
        : Math.max(WINDOW_BYTES, column - 1 + WINDOW_BYTES / 2)
  }

  append(chunk: Buffer): void
  {
    const end = Math.min(chunk.length, this.stop - this.length)
    if (end > 0)
    {
      // skip bytes that would wrap all the way around the ring in this chunk
      const start = Math.max(0, end - WINDOW_BYTES)
      const offset = (this.length + start) % WINDOW_BYTES
      const copied = chunk.copy(this.bytes, offset, start, end)
      if (start + copied < end) chunk.copy(this.bytes, 0, start + copied, end)
    }
    this.length += chunk.length
  }

  preview(): string
  {
    const kept = Math.min(this.length, this.stop)
    const left = kept > WINDOW_BYTES
    const right = this.length > kept
    const offset = kept % WINDOW_BYTES
    const bytes = left
      ? Buffer.concat([
          this.bytes.subarray(offset),
          this.bytes.subarray(0, offset),
        ])
      : this.bytes.subarray(0, kept)

    // drop leading continuation bytes & leave any clipped final code point
    // pending in the decoder. an intact line decodes exactly as before
    let start = 0
    while (left && (bytes[start] & 0xc0) === 0x80) start++
    const text = right
      ? new StringDecoder('utf8').write(bytes.subarray(start))
      : bytes.toString('utf8', start)
    return `${left ? '…' : ''}${text}${right ? '…' : ''}`
  }
}

/** Parses path\0line\0[column\0]text records across arbitrary stdout chunks. */
export class GrepStream
{
  private readonly header = Buffer.alloc(MAX_PATH_BYTES)
  private readonly window = new MatchWindow()
  private used = 0
  private field: 'path' | 'line' | 'column' | 'text' | 'skip' = 'path'
  private path = ''
  private line = ''

  constructor(private readonly emit: (line: string, path?: string) => void)
  {}

  append(chunk: Buffer): void
  {
    let start = 0
    while (start < chunk.length)
    {
      const lf = chunk.indexOf(10, start)
      this.consume(chunk.subarray(start, lf === -1 ? chunk.length : lf))
      if (lf === -1) break
      this.end()
      start = lf + 1
    }
  }

  private consume(part: Buffer): void
  {
    while (this.field !== 'text')
    {
      if (this.field === 'skip') return
      const limit = this.field === 'path' ? MAX_PATH_BYTES : MAX_NUMBER_BYTES
      const room = limit - this.used
      const nul = part.subarray(0, room + 1).indexOf(0)
      if (nul === -1 && part.length > room)
      {
        if (this.field !== 'column')
        {
          this.field = 'skip'
          return
        }
        this.missingColumn()
        break
      }
      this.used += part.copy(
        this.header,
        this.used,
        0,
        nul === -1 ? part.length : nul
      )
      if (nul === -1) return

      const value = this.header.toString('utf8', 0, this.used)
      this.used = 0
      if (this.field === 'path')
      {
        this.path = value
        this.field = 'line'
      }
      else if (this.field === 'line')
      {
        this.line = value
        this.field = 'column'
      }
      else
      {
        this.window.reset(Number(value))
        this.field = 'text'
      }
      part = part.subarray(nul + 1)
    }
    this.window.append(part)
  }

  // a zero-width match at unterminated EOF has no column. even an all-digit
  // prefix is then part of the source, so keep it until a NUL proves otherwise
  private missingColumn(): void
  {
    this.window.reset()
    this.window.append(this.header.subarray(0, this.used))
    this.field = 'text'
  }

  end(): void
  {
    if (this.field === 'column') this.missingColumn()
    if (this.field === 'text')
    {
      this.emit(`${this.path}:${this.line}:${this.window.preview()}`, this.path)
    }
    else if (this.field === 'path' && this.used)
    {
      // binary notices are plain lines w/o any field separators
      this.emit(this.header.toString('utf8', 0, this.used))
    }
    this.field = 'path'
    this.used = 0
  }
}
