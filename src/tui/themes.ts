// src/tui/themes.ts
// built-in theme definitions and lookup

import type { Theme } from './theme.js'

// all built-in themes share one heading-role mapping
const DEFAULT_HEADINGS: Theme['headings'] = [
  'primary',
  'user',
  'accent',
  'code',
]

const CORAL_REEF: Theme = {
  name: 'coral-reef',
  label: 'Coral Reef',
  description: 'warm coral & ocean teal (default)',
  roles: {
    primary: { r: 255, g: 135, b: 92 },
    accent: { r: 255, g: 164, b: 178 },
    user: { r: 53, g: 207, b: 194 },
    code: { r: 140, g: 196, b: 238 },
    muted: { r: 147, g: 171, b: 175 },
    success: { r: 114, g: 210, b: 146 },
    warning: { r: 243, g: 194, b: 100 },
    error: { r: 255, g: 112, b: 144 },
    thinking: { r: 220, g: 154, b: 214 },
    mark: { r: 255, g: 135, b: 92 },
    stem: { r: 169, g: 96, b: 74 },
    line: { r: 66, g: 86, b: 92 },
    output: { r: 185, g: 202, b: 203 },
    addText: { r: 201, g: 240, b: 214 },
    removeText: { r: 255, g: 208, b: 217 },
  },
  fills: {
    panel: { r: 29, g: 63, b: 74 },
    warn: { r: 58, g: 47, b: 26 },
    fail: { r: 41, g: 21, b: 30 },
    add: { r: 15, g: 47, b: 42 },
    addWord: { r: 29, g: 90, b: 69 },
    remove: { r: 56, g: 25, b: 36 },
    removeWord: { r: 107, g: 42, b: 61 },
    text: { r: 230, g: 239, b: 236 },
    chipText: { r: 11, g: 21, b: 25 },
  },
  logo: { sand: { r: 224, g: 184, b: 117 }, shade: { r: 199, g: 109, b: 72 } },
  headings: DEFAULT_HEADINGS,
}

const DEEP_SEA: Theme = {
  name: 'deep-sea',
  label: 'Deep Sea',
  description: 'bioluminescent cyan & violet for dark terminals',
  roles: {
    primary: { r: 122, g: 231, b: 255 },
    accent: { r: 190, g: 158, b: 255 },
    user: { r: 63, g: 224, b: 208 },
    code: { r: 122, g: 164, b: 238 },
    muted: { r: 150, g: 165, b: 188 },
    success: { r: 95, g: 220, b: 160 },
    warning: { r: 255, g: 200, b: 90 },
    error: { r: 255, g: 110, b: 110 },
    thinking: { r: 214, g: 138, b: 214 },
    mark: { r: 122, g: 231, b: 255 },
    stem: { r: 83, g: 152, b: 169 },
    line: { r: 65, g: 74, b: 88 },
    output: { r: 191, g: 200, b: 214 },
    addText: { r: 199, g: 243, b: 222 },
    removeText: { r: 255, g: 212, b: 212 },
  },
  fills: {
    panel: { r: 42, g: 55, b: 74 },
    warn: { r: 65, g: 52, b: 41 },
    fail: { r: 48, g: 34, b: 38 },
    add: { r: 31, g: 51, b: 46 },
    addWord: { r: 47, g: 95, b: 76 },
    remove: { r: 62, g: 39, b: 43 },
    removeWord: { r: 114, g: 58, b: 61 },
    text: { r: 232, g: 235, b: 240 },
    chipText: { r: 11, g: 21, b: 25 },
  },
  logo: { sand: { r: 214, g: 200, b: 154 }, shade: { r: 98, g: 181, b: 201 } },
  headings: DEFAULT_HEADINGS,
}

const SUNSET_TIDE: Theme = {
  name: 'sunset-tide',
  label: 'Sunset Tide',
  description: 'warm coral, pink & amber',
  roles: {
    primary: { r: 255, g: 146, b: 72 },
    accent: { r: 255, g: 102, b: 158 },
    user: { r: 92, g: 210, b: 202 },
    code: { r: 242, g: 176, b: 132 },
    muted: { r: 177, g: 162, b: 155 },
    success: { r: 170, g: 210, b: 110 },
    warning: { r: 255, g: 210, b: 84 },
    error: { r: 255, g: 91, b: 110 },
    thinking: { r: 214, g: 140, b: 216 },
    mark: { r: 255, g: 146, b: 72 },
    stem: { r: 166, g: 100, b: 55 },
    line: { r: 76, g: 70, b: 69 },
    output: { r: 205, g: 195, b: 191 },
    addText: { r: 225, g: 239, b: 204 },
    removeText: { r: 255, g: 204, b: 210 },
  },
  fills: {
    panel: { r: 63, g: 50, b: 69 },
    warn: { r: 65, g: 51, b: 40 },
    fail: { r: 48, g: 31, b: 37 },
    add: { r: 41, g: 50, b: 39 },
    addWord: { r: 74, g: 91, b: 58 },
    remove: { r: 62, g: 35, b: 42 },
    removeWord: { r: 114, g: 48, b: 58 },
    text: { r: 237, g: 233, b: 232 },
    chipText: { r: 11, g: 21, b: 25 },
  },
  logo: { sand: { r: 233, g: 196, b: 123 }, shade: { r: 199, g: 117, b: 61 } },
  headings: DEFAULT_HEADINGS,
}

const KELP_FOREST: Theme = {
  name: 'kelp-forest',
  label: 'Kelp Forest',
  description: 'greens, teals & earthy sand',
  roles: {
    primary: { r: 58, g: 184, b: 144 },
    accent: { r: 176, g: 222, b: 116 },
    user: { r: 104, g: 202, b: 216 },
    code: { r: 132, g: 194, b: 150 },
    muted: { r: 154, g: 163, b: 143 },
    success: { r: 118, g: 222, b: 132 },
    warning: { r: 228, g: 194, b: 84 },
    error: { r: 242, g: 106, b: 100 },
    thinking: { r: 182, g: 164, b: 216 },
    mark: { r: 58, g: 184, b: 144 },
    stem: { r: 44, g: 123, b: 100 },
    line: { r: 69, g: 75, b: 67 },
    output: { r: 196, g: 201, b: 189 },
    addText: { r: 207, g: 243, b: 212 },
    removeText: { r: 251, g: 210, b: 209 },
  },
  fills: {
    panel: { r: 28, g: 59, b: 54 },
    warn: { r: 60, g: 50, b: 40 },
    fail: { r: 47, g: 34, b: 37 },
    add: { r: 34, g: 52, b: 43 },
    addWord: { r: 55, g: 95, b: 65 },
    remove: { r: 60, g: 39, b: 41 },
    removeWord: { r: 109, g: 57, b: 57 },
    text: { r: 234, g: 235, b: 231 },
    chipText: { r: 11, g: 21, b: 25 },
  },
  logo: { sand: { r: 196, g: 194, b: 129 }, shade: { r: 49, g: 146, b: 116 } },
  headings: DEFAULT_HEADINGS,
}

const TIDE_POOL: Theme = {
  name: 'tide-pool',
  label: 'Tide Pool',
  description: 'soft pastel pinks, teals & lavender',
  roles: {
    primary: { r: 242, g: 166, b: 194 },
    accent: { r: 201, g: 166, b: 232 },
    user: { r: 143, g: 217, b: 208 },
    code: { r: 166, g: 184, b: 232 },
    muted: { r: 160, g: 165, b: 173 },
    success: { r: 150, g: 215, b: 170 },
    warning: { r: 240, g: 205, b: 130 },
    error: { r: 246, g: 126, b: 134 },
    thinking: { r: 196, g: 138, b: 184 },
    mark: { r: 242, g: 166, b: 194 },
    stem: { r: 158, g: 112, b: 131 },
    line: { r: 70, g: 74, b: 81 },
    output: { r: 197, g: 200, b: 205 },
    addText: { r: 218, g: 241, b: 225 },
    removeText: { r: 252, g: 216, b: 219 },
  },
  fills: {
    panel: { r: 60, g: 55, b: 73 },
    warn: { r: 62, g: 53, b: 48 },
    fail: { r: 47, g: 36, b: 41 },
    add: { r: 38, g: 51, b: 48 },
    addWord: { r: 67, g: 93, b: 79 },
    remove: { r: 61, g: 42, b: 47 },
    removeWord: { r: 110, g: 65, b: 70 },
    text: { r: 234, g: 235, b: 237 },
    chipText: { r: 11, g: 21, b: 25 },
  },
  logo: { sand: { r: 220, g: 198, b: 164 }, shade: { r: 189, g: 132, b: 154 } },
  headings: DEFAULT_HEADINGS,
}

const CORAL_LIGHT: Theme = {
  name: 'coral-light',
  label: 'Coral Light',
  description: 'warm coral & deep teal for light terminals',
  roles: {
    primary: { r: 168, g: 60, b: 20 },
    accent: { r: 156, g: 42, b: 96 },
    user: { r: 0, g: 106, b: 101 },
    code: { r: 28, g: 90, b: 148 },
    muted: { r: 75, g: 98, b: 104 },
    success: { r: 23, g: 112, b: 58 },
    warning: { r: 127, g: 80, b: 0 },
    error: { r: 184, g: 24, b: 67 },
    thinking: { r: 122, g: 63, b: 144 },
    mark: { r: 212, g: 86, b: 42 },
    stem: { r: 208, g: 138, b: 112 },
    line: { r: 169, g: 189, b: 189 },
    output: { r: 47, g: 69, b: 75 },
    addText: { r: 15, g: 68, b: 38 },
    removeText: { r: 109, g: 16, b: 41 },
  },
  fills: {
    panel: { r: 207, g: 228, b: 226 },
    warn: { r: 247, g: 232, b: 200 },
    fail: { r: 251, g: 227, b: 230 },
    add: { r: 213, g: 239, b: 220 },
    addWord: { r: 168, g: 220, b: 185 },
    remove: { r: 251, g: 221, b: 225 },
    removeWord: { r: 243, g: 179, b: 190 },
    text: { r: 22, g: 40, b: 46 },
    chipText: { r: 255, g: 255, b: 255 },
  },
  logo: { sand: { r: 218, g: 172, b: 111 }, shade: { r: 227, g: 151, b: 123 } },
  headings: DEFAULT_HEADINGS,
}

export const ADAPTIVE: Theme = {
  name: 'adaptive',
  label: 'Adaptive',
  description: "inherits your terminal's ANSI palette",
  // small text keeps the terminal's own foreground: ansi gray vanishes on some
  // dark schemes & dim washes out on white
  roles: {
    primary: { ansi: 'magenta' },
    accent: { ansi: 'magentaBright' },
    user: { ansi: 'cyan' },
    code: { ansi: 'blue' },
    muted: { ansi: 'default' },
    success: { ansi: 'green' },
    warning: { ansi: 'yellow' },
    error: { ansi: 'red' },
    thinking: { ansi: 'magentaBright' },
    mark: { ansi: 'magenta' },
    stem: { ansi: 'magenta', dim: true },
    line: { ansi: 'gray' },
    output: { ansi: 'default' },
    addText: { ansi: 'green' },
    removeText: { ansi: 'red' },
  },
  fills: null,
  logo: null,
  headings: DEFAULT_HEADINGS,
}

export const THEMES: readonly Theme[] = [
  CORAL_REEF,
  DEEP_SEA,
  SUNSET_TIDE,
  KELP_FOREST,
  TIDE_POOL,
  CORAL_LIGHT,
  ADAPTIVE,
]

export const DEFAULT_THEME = CORAL_REEF
// the default on a terminal w/ a light background
export const DEFAULT_LIGHT_THEME = CORAL_LIGHT

// case-insensitive lookup by id or label
export function findTheme(name: string): Theme | undefined
{
  const needle = name.trim().toLowerCase()
  return THEMES.find(
    (theme) => theme.name === needle || theme.label.toLowerCase() === needle
  )
}
