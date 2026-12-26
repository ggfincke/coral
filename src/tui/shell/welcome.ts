// src/tui/shell/welcome.ts
// startup welcome splash: half-block colony logo + wordmark, theme-tinted

import chalk, { type ChalkInstance } from 'chalk'
import { sanitizeUntrustedText } from '../../utils/untrusted-text.js'
import { getTheme, lerpRgb, roleRgb, style, type RGB } from '../theme.js'
import { center, truncateLine, visibleWidth } from '../wrap.js'
import { userHome } from '../../utils/coral-home.js'

// half-block grids: '.' empty, '#' coral, 'o' back stem, '*' tip, '=' sand
// two pixel rows render as one terminal row
const FULL_GRID = [
  '..........*........',
  '.........##........',
  '.........##........',
  '..*......##....*...',
  '..oo..*..##...oo...',
  '..oo..##.##...oo...',
  '..oo..##.##...oo...',
  '..ooo.#####..ooo...',
  '..ooo..####..ooo...',
  '*..ooo...##.ooo...*',
  '##..oo...##.oo...##',
  '######...##.#######',
  '.######..##.######.',
  '..###############..',
  '....###########....',
  '......#######......',
  '..===============..',
  '=.===============.=',
]

const COMPACT_GRID = [
  '.........*........',
  '........##........',
  '...*....##...*....',
  '...oo.*.##..oo....',
  '*..oo.####..oo...*',
  '##.ooo.###.ooo..##',
  '###.oo..##.oo..###',
  '.#####..##.#####..',
  '..#############...',
  '....#########.....',
  '..=============...',
  '=.==============.=',
]

const WHITE: RGB = { r: 255, g: 255, b: 255 }

// chat-area rows needed for each logo plus one blank row above & below
const FULL_MIN_ROWS = 11
const COMPACT_MIN_ROWS = 8

export interface WelcomeOptions
{
  width: number
  rows: number
  model?: string
  cwd: string
}

interface LogoPalette
{
  coral: RGB
  tip: RGB
  sand: RGB
  shade: RGB
}

// stays coral through the branches, warming toward sand near the base
function pixelRgb(palette: LogoPalette, ch: string, t: number): RGB
{
  if (ch === 'o') return palette.shade
  if (ch === '*') return palette.tip
  if (ch === '=') return palette.sand
  return lerpRgb(
    lerpRgb(palette.tip, palette.coral, Math.min(0.55 + t * 2, 1)),
    palette.sand,
    Math.pow(t, 2.4) * 0.8
  )
}

function sameRgb(a: RGB, b: RGB): boolean
{
  return a.r === b.r && a.g === b.g && a.b === b.b
}

function paintRgbCell(top: RGB | null, low: RGB | null): string
{
  if (top && low)
  {
    const fg = chalk.rgb(top.r, top.g, top.b)
    return sameRgb(top, low) ? fg('█') : fg.bgRgb(low.r, low.g, low.b)('▀')
  }
  if (top) return chalk.rgb(top.r, top.g, top.b)('▀')
  return low ? chalk.rgb(low.r, low.g, low.b)('▄') : ' '
}

function paintAnsiCell(top: string, low: string): string
{
  const fg = (ch: string): ChalkInstance =>
    ch === 'o'
      ? style('mark').dim
      : style(ch === '*' ? 'accent' : ch === '=' ? 'warning' : 'mark')
  const on = (ch: string, base: ChalkInstance): ChalkInstance =>
    ch === '*'
      ? base.bgMagentaBright
      : ch === '='
        ? base.bgYellow
        : base.bgMagenta
  if (top === '.') return low === '.' ? ' ' : fg(low)('▄')
  if (low === '.') return fg(top)('▀')
  if (top === low) return fg(top)('█')
  // dim only applies to foreground, so the back pixel is always drawn there
  return low === 'o' ? on(top, fg(low))('▄') : on(low, fg(top))('▀')
}

function paintPlainCell(top: string, low: string): string
{
  if (top === '.') return low === '.' ? ' ' : '▄'
  return low === '.' ? '▀' : '█'
}

// render half-block logo rows: rgb theme, dimmed ansi fallback, or solid silhouette
function paintLogo(grid: readonly string[]): string[]
{
  const logo = chalk.level > 0 ? getTheme().logo : null
  const coral = logo ? roleRgb('mark') : null
  const palette: LogoPalette | null =
    logo && coral
      ? {
          coral,
          tip: lerpRgb(coral, WHITE, 0.45),
          sand: logo.sand,
          shade: logo.shade,
        }
      : null
  const last = Math.max(grid.length - 1, 8)
  const rows: string[] = []
  for (let y = 0; y < grid.length; y += 2)
  {
    const topRow = grid[y]!
    const lowRow = grid[y + 1]!
    let line = ''
    for (let x = 0; x < topRow.length; x++)
    {
      const top = topRow[x]!
      const low = lowRow[x]!
      if (chalk.level === 0) line += paintPlainCell(top, low)
      else if (palette)
        line += paintRgbCell(
          top === '.' ? null : pixelRgb(palette, top, y / last),
          low === '.' ? null : pixelRgb(palette, low, (y + 1) / last)
        )
      else line += paintAnsiCell(top, low)
    }
    rows.push(line)
  }
  return rows
}

export function shortenCwd(cwd: string): string
{
  const home = userHome()
  if (cwd === home) return '~'
  if (cwd.startsWith(home + '/')) return '~' + cwd.slice(home.length)
  return cwd
}

function wordmarkText(): string
{
  return style('muted')('welcome to ') + style('primary').bold('coral')
}

// muted cwd · model · /help line, dropping cwd then model until it fits maxWidth
function infoText(
  cwd: string,
  model: string | undefined,
  maxWidth: number
): string
{
  let parts = [shortenCwd(cwd), model, '/help']
    .filter((part): part is string => Boolean(part))
    .map((part) => sanitizeUntrustedText(part).replace(/\s+/gu, ' '))
  while (parts.length > 1 && visibleWidth(parts.join(' · ')) > maxWidth)
    parts = parts.slice(1)
  let text = parts.join(' · ')
  // final guard for pathologically narrow widths
  if (visibleWidth(text) > maxWidth) text = truncateLine(text, maxWidth)
  return style('muted')(text)
}

// coral on the left, text block vertically centered to its right; unit centered
function composeHorizontal(
  logoRows: string[],
  logoCols: number,
  textLines: string[],
  width: number,
  gap: number
): string[]
{
  const textWidth = Math.max(...textLines.map((line) => visibleWidth(line)))
  const blockWidth = logoCols + gap + textWidth
  const indent = ' '.repeat(Math.max(Math.floor((width - blockWidth) / 2), 0))
  const textTop = Math.round((logoRows.length - textLines.length) / 2)
  return logoRows.map((row, y) =>
  {
    const offset = y - textTop
    const text =
      offset >= 0 && offset < textLines.length ? textLines[offset] : ''
    return text ? indent + row + ' '.repeat(gap) + text : indent + row
  })
}

// try one logo tier: side-by-side first, then stacked if the rows allow
function tryLogo(
  grid: readonly string[],
  minRows: number,
  opts: WelcomeOptions,
  wordmark: string,
  gap: number
): string[] | null
{
  const { width, rows, model, cwd } = opts
  const logoCols = grid[0]!.length
  const logoHeight = grid.length / 2
  if (rows < minRows || width < logoCols) return null

  const textColWidth = width - logoCols - gap
  if (textColWidth >= visibleWidth(wordmark))
  {
    const logoRows = paintLogo(grid)
    const info = infoText(cwd, model, textColWidth)
    return composeHorizontal(logoRows, logoCols, [wordmark, info], width, gap)
  }

  // stack under the logo only if logo + blank + 2 text lines fit
  if (rows >= logoHeight + 3)
  {
    const logoRows = paintLogo(grid)
    const info = infoText(cwd, model, width)
    return [
      ...logoRows.map((row) => center(row, width)),
      '',
      center(wordmark, width),
      center(info, width),
    ]
  }

  return null
}

export function buildWelcomeLines(opts: WelcomeOptions): string[]
{
  const { width, rows, model, cwd } = opts
  if (rows <= 0 || width <= 0) return []

  const rawWordmark = wordmarkText()
  const wordmark =
    visibleWidth(rawWordmark) > width
      ? truncateLine(rawWordmark, width)
      : rawWordmark
  const gap = width < 70 ? 3 : 4

  const full = tryLogo(FULL_GRID, FULL_MIN_ROWS, opts, wordmark, gap)
  if (full) return full

  const compact = tryLogo(COMPACT_GRID, COMPACT_MIN_ROWS, opts, wordmark, gap)
  if (compact) return compact

  if (rows === 1) return [center(wordmark, width)]
  const info = infoText(cwd, model, width)
  return [center(wordmark, width), center(info, width)]
}
