// src/skills/parse.ts
// skill markdown frontmatter

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const FRONTMATTER_OPEN = /^---[ \t]*\r?\n/
const FRONTMATTER_CLOSE = /\r?\n---[ \t]*(?:\r?\n|$)/
const BLOCK_SCALAR = /^([>|])(?:[1-9][+-]?|[+-][1-9]?)?$/

export interface SkillFrontmatter
{
  name: string
  description: string
}

export type SkillFrontmatterResult =
  { ok: true; frontmatter: SkillFrontmatter } | { ok: false; reason: string }

function unquote(value: string): string
{
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  )
  {
    return trimmed.slice(1, -1).replace(/\\(["'\\])/g, '$1')
  }
  return trimmed
}

// a value w/ the indented & blank lines that continue it. `>` & `|` blocks and
// wrapped plain or quoted text join w/ spaces, except `|` keeps its line breaks
function joinValue(first: string, continuation: readonly string[]): string
{
  const rest = continuation.map((line) => line.trim())
  const block = first.trim().match(BLOCK_SCALAR)
  if (block) return rest.join(block[1] === '>' ? ' ' : '\n').trim()
  // a comment on its own line is not part of a plain value; `#12` is text
  const quoted = /^["']/.test(first.trim() || (rest.find(Boolean) ?? ''))
  const text = quoted ? rest : rest.filter((line) => !/^#(?:\s|$)/.test(line))
  return unquote([first.trim(), ...text].filter(Boolean).join(' ')).trim()
}

function frontmatterResult(
  name: string,
  description: string
): SkillFrontmatterResult
{
  if (!name) return { ok: false, reason: 'no name in the frontmatter' }
  if (!SKILL_NAME_RE.test(name) || name.length > 128)
  {
    return { ok: false, reason: `invalid name: ${name}` }
  }
  if (!description)
  {
    return { ok: false, reason: 'no description in the frontmatter' }
  }
  return { ok: true, frontmatter: { name, description } }
}

// parse name + description from YAML-like frontmatter; other keys are ignored
export function parseSkillFrontmatter(text: string): SkillFrontmatterResult
{
  const body = text.replace(/^\uFEFF/, '')
  const open = body.match(FRONTMATTER_OPEN)
  if (!open) return { ok: false, reason: 'no frontmatter' }

  const rest = body.slice(open[0].length)
  const close = rest.match(FRONTMATTER_CLOSE)
  if (!close) return { ok: false, reason: 'frontmatter is not closed' }

  const raw = rest.slice(0, close.index)
  const lines = raw.split(/\r?\n/)
  let name = ''
  let description = ''
  for (let index = 0; index < lines.length; index++)
  {
    const match = lines[index]!.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/)
    if (!match) continue
    const key = match[1]
    const continuation: string[] = []
    while (index + 1 < lines.length && /^(?:\s|$)/.test(lines[index + 1]!))
    {
      continuation.push(lines[++index]!)
    }
    const value = joinValue(match[2] ?? '', continuation)
    if (key === 'name') name = value
    else if (key === 'description') description = value
  }

  return frontmatterResult(name, description)
}
