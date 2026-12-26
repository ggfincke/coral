// src/tools/edit-operation.ts
// apply edit preconditions and compute the post-edit string

// why an edit was refused; ambiguous, no_change, repeated_lines &
// indent_mismatch come from a whitespace-normalized match Coral can't apply safely
export type EditRefusalReason =
  | 'empty'
  | 'identical'
  | 'not_found'
  | 'multiple'
  | 'ambiguous'
  | 'no_change'
  | 'repeated_lines'
  | 'indent_mismatch'
  | 'line_endings'

// share this transformation between editTool.execute and the approval preview
export type ApplyEditResult =
  | { ok: true; after: string; count: number; matchType: 'exact' | 'fuzzy' }
  | { ok: false; reason: EditRefusalReason; count: number }

// capture a line's leading whitespace for fuzzy-match re-basing, excluding BOM
function leadingWhitespace(line: string): string
{
  const match = line.match(/^[^\S\r\n\uFEFF]*/)
  return match ? match[0] : ''
}

// normalize a line for whitespace-tolerant matching by dropping a trailing CR and
// trimming both ends
function editLineKey(line: string): string
{
  return line.replace(/\r$/, '').trim()
}

// retain indentation when identifying unchanged replacement lines
function retainedLineKey(line: string): string
{
  return line.replace(/\r$/, '').trimEnd()
}

// use prefix fallback to scan repetitive blocks without rescanning their lines
function findBlockStarts(
  beforeKeys: string[],
  oldKeys: string[],
  allowOverlap: boolean
): number[]
{
  const prefixes = new Array<number>(oldKeys.length).fill(0)
  for (let i = 1, matched = 0; i < oldKeys.length; i++)
  {
    while (matched > 0 && oldKeys[i] !== oldKeys[matched])
    {
      matched = prefixes[matched - 1]
    }
    if (oldKeys[i] === oldKeys[matched]) matched++
    prefixes[i] = matched
  }

  const starts: number[] = []
  for (let i = 0, matched = 0; i < beforeKeys.length; i++)
  {
    while (matched > 0 && beforeKeys[i] !== oldKeys[matched])
    {
      matched = prefixes[matched - 1]
    }
    if (beforeKeys[i] === oldKeys[matched]) matched++
    if (matched === oldKeys.length)
    {
      starts.push(i - oldKeys.length + 1)
      // replacing every block needs leftmost non-overlap; a unique match has to
      // see the overlapping ones too
      matched = allowOverlap ? prefixes[matched - 1] : 0
    }
  }
  return starts
}

// bound every retained line's possible source positions through ordered anchors
function retainedLineBounds(
  oldKeys: string[],
  newKeys: string[]
): { earliest: number[]; latest: number[] } | null
{
  const knownKeys = new Set(oldKeys)
  const earliest = new Array<number>(newKeys.length).fill(-1)
  const latest = new Array<number>(newKeys.length).fill(-1)
  let cursor = 0
  for (let i = 0; i < newKeys.length; i++)
  {
    if (!knownKeys.has(newKeys[i])) continue
    while (cursor < oldKeys.length && oldKeys[cursor] !== newKeys[i]) cursor++
    if (cursor === oldKeys.length) return null
    earliest[i] = cursor++
  }
  cursor = oldKeys.length - 1
  for (let i = newKeys.length - 1; i >= 0; i--)
  {
    if (!knownKeys.has(newKeys[i])) continue
    while (cursor >= 0 && oldKeys[cursor] !== newKeys[i]) cursor--
    latest[i] = cursor--
  }
  return { earliest, latest }
}

// split into content lines and drop the trailing '' from a final newline
// (it's a boundary, not a line to match or replace)
function contentLines(text: string): string[]
{
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

// report whether old_string & the matched file lines indent a corresponding line
// w/ different units; compare line by line so alignment spaces on one line (a
// column-0 JSDoc ` * `, a Makefile continuation) don't stand in for the file's unit
function indentUnitsDiffer(oldLines: string[], fileLines: string[]): boolean
{
  for (let i = 0; i < oldLines.length; i++)
  {
    if (oldLines[i].trim() === '') continue
    const oldUnit = leadingWhitespace(oldLines[i])[0]
    const fileUnit = leadingWhitespace(fileLines[i])[0]
    if (oldUnit && fileUnit && oldUnit !== fileUnit) return true
  }
  return false
}

// how one old_string indent shows up in the matched file lines
interface IndentPair
{
  from: string
  to: string
}

/** What the matched lines say about indentation; blank lines don't count. */
interface IndentEvidence
{
  // the first non-blank line, which old_string may start partway into
  base: IndentPair
  // every distinct pair of the match
  pairs: IndentPair[]
  // only the base line lost its indent; the other lines were copied exactly
  baseStripped: boolean
  // old_string lost all indentation, so its levels can't be told apart
  flat: boolean
  unitsDiffer: boolean
}

function readIndentEvidence(
  oldLines: string[],
  fileLines: string[]
): IndentEvidence
{
  const all: IndentPair[] = []
  for (let i = 0; i < oldLines.length; i++)
  {
    if (oldLines[i].trim() === '') continue
    all.push({
      from: leadingWhitespace(oldLines[i]),
      to: leadingWhitespace(fileLines[i]),
    })
  }
  const [base, ...rest] = all
  return {
    base,
    pairs: [
      ...new Map(
        all.map((pair) => [`${pair.from}\n${pair.to}`, pair])
      ).values(),
    ],
    baseStripped:
      base.from === '' &&
      base.to !== '' &&
      rest.length > 0 &&
      rest.every((pair) => pair.from === pair.to),
    flat: all.every((pair) => pair.from === '' && pair.to !== ''),
    unitsDiffer: indentUnitsDiffer(oldLines, fileLines),
  }
}

// move an indent old_string doesn't show by the shift of one it does; null when
// tabs meet spaces, since adding their counts would mix them
function shiftIndent(indent: string, { from, to }: IndentPair): string | null
{
  // a deeper line keeps its extra indent verbatim, so alignment spaces after a
  // tab stay spaces instead of being counted as tabs
  if (indent.startsWith(from)) return to + indent.slice(from.length)
  // otherwise compare leading units only
  const units = new Set([from[0], indent[0], to[0]].filter(Boolean))
  if (units.size > 1) return null
  const cols = Math.max(0, to.length + indent.length - from.length)
  return (to[0] ?? indent[0] ?? ' ').repeat(cols)
}

// pick the file indent for a changed line; unchanged lines reuse the file
// verbatim. null when the matched lines leave more than one answer
function rebaseIndent(
  indent: string,
  isFirst: boolean,
  evidence: IndentEvidence
): string | null
{
  const { base, pairs, baseStripped, flat, unitsDiffer } = evidence
  // new_string starts where old_string does, so their first lines share a level
  if (isFirst && indent === base.from) return base.to
  const levels = new Set(
    pairs.filter((pair) => pair.from === indent).map((pair) => pair.to)
  )
  if (levels.size > 1 && !flat) return null
  // below a stripped first line, no indent means column 0 or that line's level
  if (indent === base.from) return baseStripped ? null : base.to
  if (unitsDiffer) return null
  if (levels.size === 1) return [...levels][0]

  const shifted = new Set<string>()
  for (const pair of pairs)
  {
    if (baseStripped && pair === base) continue
    const moved = shiftIndent(indent, pair)
    if (moved !== null) shifted.add(moved)
  }
  return shifted.size === 1 ? [...shifted][0] : null
}

// match an edit block by normalized lines, preserving unchanged file text and
// refusing ambiguous matches
function applyFuzzyEdit(
  before: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): ApplyEditResult
{
  const refuse = (reason: EditRefusalReason, count = 0): ApplyEditResult => ({
    ok: false,
    reason,
    count,
  })
  const hasBom = before.startsWith('\uFEFF')
  const fileBefore = hasBom ? before.slice(1) : before
  const cleanOld =
    hasBom && oldString.startsWith('\uFEFF') ? oldString.slice(1) : oldString
  const cleanNew =
    hasBom && newString.startsWith('\uFEFF') ? newString.slice(1) : newString
  const beforeLines = fileBefore.split('\n')
  const oldLines = contentLines(cleanOld)
  // treat an empty replacement as deletion instead of splicing a stray blank line
  const newLines =
    cleanNew === ''
      ? []
      : contentLines(cleanNew).map((line) => line.replace(/\r$/, ''))
  if (oldLines.length === 0) return refuse('not_found')

  const oldKeys = oldLines.map(editLineKey)
  // reject an all-blank old_string because it can match any blank-line run
  if (oldKeys.every((key) => key === '')) return refuse('not_found')

  // the file's final newline is a boundary, so a blank old line can't match it
  const starts = findBlockStarts(
    contentLines(fileBefore).map(editLineKey),
    oldKeys,
    !replaceAll
  )
  if (starts.length === 0) return refuse('not_found')
  if (starts.length > 1 && !replaceAll)
  {
    return refuse('ambiguous', starts.length)
  }

  const retainedKeys = oldLines.map(retainedLineKey)
  const bounds = retainedLineBounds(retainedKeys, newLines.map(retainedLineKey))
  if (!bounds) return refuse('repeated_lines')
  const firstNew = newLines.findIndex((line) => line.trim() !== '')
  const result: string[] = []
  let cursor = 0
  for (const start of starts)
  {
    const fileLines = beforeLines.slice(start, start + oldLines.length)
    const evidence = readIndentEvidence(oldLines, fileLines)
    const useCrlf = fileLines.some((line) => line.endsWith('\r'))
    // count source-text changes per key so an interval check never rescans a run
    const changes = new Array<number>(oldLines.length)
    const lastByKey = new Map<string, number>()
    for (let j = 0; j < oldLines.length; j++)
    {
      const previous = lastByKey.get(retainedKeys[j])
      changes[j] =
        previous === undefined
          ? 0
          : changes[previous] + Number(fileLines[previous] !== fileLines[j])
      lastByKey.set(retainedKeys[j], j)
    }
    for (; cursor < start; cursor++) result.push(beforeLines[cursor])
    for (let j = 0; j < newLines.length; j++)
    {
      const earliest = bounds.earliest[j]
      if (earliest >= 0)
      {
        // repeated anchors may be interchangeable only when their bytes agree
        if (changes[earliest] !== changes[bounds.latest[j]])
        {
          return refuse('repeated_lines')
        }
        // the file's last line has no line break until another one follows it
        const needsCr =
          useCrlf &&
          start + earliest === beforeLines.length - 1 &&
          j < newLines.length - 1
        result.push(needsCr ? `${fileLines[earliest]}\r` : fileLines[earliest])
        continue
      }
      const line = newLines[j]
      if (line.trim() === '')
      {
        result.push(useCrlf ? '\r' : '')
        continue
      }
      const indent = leadingWhitespace(line)
      const rebased = rebaseIndent(indent, j === firstNew, evidence)
      if (rebased === null) return refuse('indent_mismatch')
      const text = rebased + line.slice(indent.length)
      result.push(useCrlf ? `${text}\r` : text)
    }
    cursor = start + oldLines.length
  }
  for (; cursor < beforeLines.length; cursor++) result.push(beforeLines[cursor])
  // a CR belongs to the line break after it, so the last line never gains one
  const last = result.length - 1
  if (last >= 0 && !fileBefore.endsWith('\r'))
  {
    result[last] = result[last].replace(/\r$/, '')
  }

  const after = (hasBom ? '\uFEFF' : '') + result.join('\n')
  // report whitespace-only no-ops instead of writing an unchanged file
  if (after === before) return refuse('no_change')
  return { ok: true, after, count: starts.length, matchType: 'fuzzy' }
}

// true when every line break in the file is CRLF & no lone CR exists; only
// then do edits normalize line endings to CRLF (mixed files keep new_string)
function isAllCrlf(before: string): boolean
{
  return before.includes('\r\n') && !/(?<!\r)\n|\r(?!\n)/.test(before)
}

function toLf(text: string): string
{
  return text.replaceAll('\r\n', '\n')
}

function applyTextEdit(
  before: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): ApplyEditResult
{
  // count non-overlapping occurrences
  const count = before.split(oldString).length - 1
  if (count > 1 && !replaceAll) return { ok: false, reason: 'multiple', count }
  // a second place can start inside the first one; look once, since counting
  // them all is quadratic on a long run
  if (count === 1 && !replaceAll)
  {
    const second = before.indexOf(oldString, before.indexOf(oldString) + 1)
    if (second !== -1) return { ok: false, reason: 'multiple', count: 2 }
  }
  if (count >= 1)
  {
    const after = replaceAll
      ? before.replaceAll(oldString, () => newString)
      : before.replace(oldString, () => newString)
    return { ok: true, after, count, matchType: 'exact' }
  }
  // try a whitespace-tolerant block match after an exact miss
  return applyFuzzyEdit(before, oldString, newString, replaceAll)
}

export function applyEdit(
  before: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): ApplyEditResult
{
  if (!oldString) return { ok: false, reason: 'empty', count: 0 }
  if (oldString === newString)
  {
    return { ok: false, reason: 'identical', count: 0 }
  }
  if (!isAllCrlf(before))
  {
    return applyTextEdit(before, oldString, newString, replaceAll)
  }

  // match an all-CRLF file as LF text & write its own line breaks back; a match
  // that ends inside a CRLF pair takes the whole pair
  const split = oldString.endsWith('\r')
  const target = toLf(split ? `${oldString}\n` : oldString)
  const inserted = toLf(split ? `${newString}\n` : newString)
  if (target === inserted)
  {
    return { ok: false, reason: 'line_endings', count: 0 }
  }
  const edited = applyTextEdit(toLf(before), target, inserted, replaceAll)
  return edited.ok
    ? { ...edited, after: edited.after.replaceAll('\n', '\r\n') }
    : edited
}

// describe the first-line mismatch after exact and fuzzy matching fail; a
// single-line old_string that matches on whitespace never gets here because the
// fuzzy path finds it
export function describeEditMiss(before: string, oldString: string): string
{
  const lines = contentLines(oldString)
  const firstNonBlank = lines.find((line) => line.trim() !== '')
  if (!firstNonBlank) return ''
  const target = firstNonBlank.trim()
  const beforeLines = before.split('\n')
  for (let i = 0; i < beforeLines.length; i++)
  {
    if (beforeLines[i].trim() === target)
    {
      return ` Line ${i + 1} is the earliest match for the first nonblank line of old_string. Re-read the intended region and copy the exact text.`
    }
  }
  return ' No file line matches the first nonblank line of old_string. Re-read the file to copy the exact text.'
}
