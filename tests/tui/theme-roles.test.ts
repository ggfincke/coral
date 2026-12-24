// tests/tui/theme-roles.test.ts
// theme colors stay readable & fills switch off where they cannot be painted

import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import chalk from 'chalk'
import { THEMES, findTheme } from '../../src/tui/themes.js'
import {
  fillStyle,
  getTheme,
  selectionStyle,
  setTheme,
  type RGB,
} from '../../src/tui/theme.js'

function luminance({ r, g, b }: RGB): number
{
  const [lr, lg, lb] = [r, g, b].map((value) =>
  {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb
}

function contrast(a: RGB, b: RGB): number
{
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (high! + 0.05) / (low! + 0.05)
}

describe('theme fills', () =>
{
  it('text on every painted fill clears 4.5:1', () =>
  {
    for (const { name, roles, fills } of THEMES)
    {
      if (!fills) continue
      const pairs: Array<[string, RGB, RGB]> = [
        ['text on panel', fills.text, fills.panel],
        ['muted on panel', roles.muted as RGB, fills.panel],
        ['user on panel', roles.user as RGB, fills.panel],
        ['code on panel', roles.code as RGB, fills.panel],
        ['text on warn', fills.text, fills.warn],
        ['warning on warn', roles.warning as RGB, fills.warn],
        ['code on warn', roles.code as RGB, fills.warn],
        ['text on fail', fills.text, fills.fail],
        ['error on fail', roles.error as RGB, fills.fail],
        ['addText on add', roles.addText as RGB, fills.add],
        ['addText on addWord', roles.addText as RGB, fills.addWord],
        ['removeText on remove', roles.removeText as RGB, fills.remove],
        ['removeText on removeWord', roles.removeText as RGB, fills.removeWord],
        ['chip on warning', fills.chipText, roles.warning as RGB],
        ['chip on primary', fills.chipText, roles.primary as RGB],
        ['chip on text', fills.chipText, fills.text],
      ]
      for (const [pair, ink, ground] of pairs)
        assert.ok(contrast(ink, ground) >= 4.5, `${name}: ${pair}`)
    }
  })

  it('paints only w/ truecolor & a theme that has fills', () =>
  {
    const previous = getTheme()
    const level = chalk.level
    try
    {
      setTheme(findTheme('coral-reef')!)
      chalk.level = 3
      assert.ok(fillStyle('panel')!('x').includes('[48;2;'))
      // 256 colors would round the dark tints to a mid gray
      chalk.level = 2
      assert.equal(fillStyle('panel'), null)
      chalk.level = 3
      setTheme(findTheme('adaptive')!)
      assert.equal(fillStyle('panel'), null)
      assert.ok(selectionStyle()('x').includes('[7m'))
    }
    finally
    {
      chalk.level = level
      setTheme(previous)
    }
  })
})
