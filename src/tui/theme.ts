// src/tui/theme.ts
// role-based theme system: mutable active theme and call-time style accessors

import chalk, { Chalk, type ChalkInstance } from 'chalk'
import { ADAPTIVE, DEFAULT_THEME } from './themes.js'

// text & line colors; mark tints the sprig, stem the branches under it, line
// the rules & dividers, output plain tool output
export type Role =
  | 'primary'
  | 'accent'
  | 'user'
  | 'code'
  | 'muted'
  | 'success'
  | 'warning'
  | 'error'
  | 'thinking'
  | 'mark'
  | 'stem'
  | 'line'
  | 'output'
  | 'addText'
  | 'removeText'

// backgrounds for the few raised or tinted areas
export type Fill =
  'panel' | 'warn' | 'fail' | 'add' | 'addWord' | 'remove' | 'removeWord'

export type RGB = { r: number; g: number; b: number }

// ansi names defer to the user's terminal scheme (adaptive theme)
export type AnsiColor =
  // the terminal's own foreground
  | 'default'
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'gray'
  | 'blackBright'
  | 'redBright'
  | 'greenBright'
  | 'yellowBright'
  | 'blueBright'
  | 'magentaBright'
  | 'cyanBright'
  | 'whiteBright'

export type RoleColor = RGB | { ansi: AnsiColor; dim?: boolean }

// body text on fills & chips needs its own color: the terminal's foreground
// may not read on a tinted background
export interface ThemeFills extends Record<Fill, RGB>
{
  text: RGB
  chipText: RGB
}

export interface Theme
{
  // kebab-case id used by /theme and preferences
  name: string
  label: string
  description: string
  roles: Record<Role, RoleColor>
  // null -> nothing is painted & shapes fall back to outlines
  fills: ThemeFills | null
  // splash colors: sand base & shaded back stems; null -> ansi roles
  logo: { sand: RGB; shade: RGB } | null
  // markdown heading roles, h1 -> h4
  headings: [Role, Role, Role, Role]
}

let active: Theme = DEFAULT_THEME
// bumped on every switch; cache keys include it so styled lines re-render
let generation = 0

export function getTheme(): Theme
{
  return active
}

export function setTheme(theme: Theme): void
{
  active = theme
  generation++
}

export function getThemeGeneration(): number
{
  return generation
}

// chalk foreground style for a role, resolved at call time; w/ 16 colors the
// rgb roles round to black or to each other, so the ansi ones stand in
export function style(role: Role): ChalkInstance
{
  const { roles } = chalk.level === 1 ? ADAPTIVE : active
  return colorStyle(roles[role])
}

// 256-color code closest to an rgb color, from the 6x6x6 cube or the gray ramp
function closestAnsi256({ r, g, b }: RGB): number
{
  // cube levels are 0, 95, 135, 175, 215 & 255
  const step = (v: number): number =>
    v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40)
  const level = (index: number): number => (index === 0 ? 0 : 55 + index * 40)
  const distance = (cr: number, cg: number, cb: number): number =>
    (cr - r) ** 2 + (cg - g) ** 2 + (cb - b) ** 2

  const [ri, gi, bi] = [step(r), step(g), step(b)]
  // the ramp holds 24 grays from 8 to 238
  const ramp = Math.round(((r + g + b) / 3 - 8) / 10)
  const grayIndex = Math.min(Math.max(ramp, 0), 23)
  const gray = 8 + grayIndex * 10
  return distance(gray, gray, gray) < distance(level(ri), level(gi), level(bi))
    ? 232 + grayIndex
    : 16 + 36 * ri + 6 * gi + bi
}

export function colorStyle(color: RoleColor): ChalkInstance
{
  if (!('ansi' in color))
  {
    // chalk's own rounding lightens dark inks until they fail on white
    return chalk.level === 2
      ? chalk.ansi256(closestAnsi256(color))
      : chalk.rgb(color.r, color.g, color.b)
  }
  const base = color.ansi === 'default' ? chalk : chalk[color.ansi]
  return color.dim ? base.dim : base
}

// 256-color terminals round the dark tints to a mid gray, so fills need truecolor
export function activeFills(): ThemeFills | null
{
  return chalk.level >= 3 ? active.fills : null
}

// background w/ its own text color, or null when nothing should be painted
export function fillStyle(fill: Fill): ChalkInstance | null
{
  const fills = activeFills()
  if (!fills) return null
  const { text } = fills
  const { r, g, b } = fills[fill]
  return chalk.rgb(text.r, text.g, text.b).bgRgb(r, g, b)
}

// inline code spans
export function codeSpanStyle(): ChalkInstance
{
  const fills = activeFills()
  if (!fills) return style('code')
  const { r, g, b } = fills.panel
  return style('code').bgRgb(r, g, b)
}

// inverse is not a color, so cursors & picked rows keep it when color is off
export const inverse: ChalkInstance = new Chalk({ level: 1 }).inverse

// the picked row in lists; inverse always stays legible w/o fills
export function selectionStyle(): ChalkInstance
{
  return fillStyle('panel') ?? inverse
}

// color value for Ink <Text> props: hex string or ansi name
export function inkColor(role: Role): string | undefined
{
  const color = active.roles[role]
  if ('ansi' in color) return color.ansi === 'default' ? undefined : color.ansi
  const hex = [color.r, color.g, color.b]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
  return `#${hex}`
}

// raw rgb for animations; null for ansi-based roles
export function roleRgb(role: Role): RGB | null
{
  const color = active.roles[role]
  return 'ansi' in color ? null : color
}

// linear interpolate between two numbers, rounded to an integer
function lerp(a: number, b: number, t: number): number
{
  return Math.round(a + (b - a) * t)
}

// linear interpolate between two RGB colors
export function lerpRgb(a: RGB, b: RGB, t: number): RGB
{
  return {
    r: lerp(a.r, b.r, t),
    g: lerp(a.g, b.g, t),
    b: lerp(a.b, b.b, t),
  }
}

// bold heading style for markdown; depths past h4 are plain bold
export function headingStyle(depth: number): ChalkInstance
{
  const role = active.headings[depth - 1]
  return role ? style(role).bold : chalk.bold
}
