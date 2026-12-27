// src/cli/interactive.tsx
// parse interactive CLI args and render the TUI

import { resolve } from 'node:path'
import chalk from 'chalk'
import { isSessionDirectory, sameWorkspace } from '../session/resume.js'
import type { CliOptions } from './args.js'
import { loadPrefs } from '../config/prefs.js'
import { assertCoralConfigReadable } from '../config/project-config.js'
import { listSessions, rebindSessionCwd } from '../session/store.js'
import { resolveResumeSession } from '../session/resume.js'
import { setTheme } from '../tui/theme.js'
import { toErrorMessage } from '../utils/errors.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import { tapTerminalControls } from '../tui/input/control-tap.js'
import { DEFAULT_LIGHT_THEME, findTheme, THEMES } from '../tui/themes.js'
import {
  askLightBackground,
  kittyKeyboardOptIn,
  noColorRequested,
} from '../tui/shell/terminal-prefs.js'
import {
  formatCliResumeError,
  formatCliSessionList,
} from '../tui/commands/session-output.js'
import { launchCliApp } from './app-launch.js'

// React & react-reconciler choose their build while loading; restore NODE_ENV
// right after so bash, MCP, editor & other child processes never inherit it
async function loadInteractiveRuntime()
{
  const unset = process.env.NODE_ENV === undefined
  if (unset) process.env.NODE_ENV = 'production'
  try
  {
    const [{ createElement }, { render }, { default: App }] = await Promise.all(
      [import('react'), import('ink'), import('../tui/App.js')]
    )
    return { createElement, render, App }
  }
  finally
  {
    if (unset) delete process.env.NODE_ENV
  }
}

export async function runInteractiveCli(
  opts: CliOptions,
  releaseClosedOutput?: () => void
): Promise<void>
{
  const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd()
  if (!isSessionDirectory(cwd))
  {
    console.error(`Not a workspace directory: ${cwd}`)
    process.exitCode = 1
    return
  }
  // chalk reads FORCE_COLOR but not NO_COLOR
  if (noColorRequested()) chalk.level = 0
  // resolve theme: --theme flag > saved prefs > default for the background
  let themeChosen = true
  if (opts.theme)
  {
    const theme = findTheme(opts.theme)
    if (!theme)
    {
      console.error(`Unknown theme: ${opts.theme}`)
      console.error(`Available themes: ${THEMES.map((t) => t.name).join(', ')}`)
      process.exit(1)
    }
    setTheme(theme)
  }
  else
  {
    const saved = loadPrefs().theme
    const theme = saved ? findTheme(saved) : undefined
    themeChosen = theme !== undefined || noColorRequested()
    if (saved)
    {
      if (theme) setTheme(theme)
      else console.error(`Ignoring unknown theme in prefs.json: ${saved}`)
    }
    // honor NO_COLOR / FORCE_COLOR=0 by forcing the ANSI-adaptive palette
    if (noColorRequested())
    {
      const adaptive = findTheme('adaptive')
      if (adaptive) setTheme(adaptive)
    }
  }

  // handle --sessions by listing sessions and exiting
  if (opts.sessions)
  {
    console.log(
      formatCliSessionList(
        (await listSessions()).filter(
          (session) => !opts.cwd || sameWorkspace(session.cwd, cwd)
        )
      )
    )
    // return instead of exiting so a large list finishes draining into a pipe
    process.exitCode = 0
    return
  }

  // resolve session to resume (if any)
  let resumeSessionId: string | undefined
  let workspace = cwd
  let rebindSession: { from: string; updatedAt: string } | undefined

  if (opts.session)
  {
    const resolution = await resolveResumeSession({
      requestedId: opts.session,
      allowPrefix: true,
      requireExistingCwd: true,
      rebindMissingCwd: opts.cwd ? cwd : undefined,
    })

    if (resolution.type !== 'target')
    {
      console.error(formatCliResumeError(resolution))
      process.exit(1)
    }

    if (opts.cwd && !sameWorkspace(cwd, resolution.session.cwd))
    {
      console.error(
        `Session workspace ${resolution.session.cwd} conflicts with --cwd ${cwd}.`
      )
      process.exitCode = 1
      return
    }
    resumeSessionId = resolution.session.id
    workspace = resolution.session.cwd
    if (resolution.reboundFrom)
    {
      rebindSession = {
        from: resolution.reboundFrom,
        updatedAt: resolution.session.updatedAt,
      }
    }
  }
  else if (opts.resume)
  {
    const resolution = await resolveResumeSession({
      requireExistingCwd: true,
      cwd: opts.cwd ? cwd : undefined,
    })

    if (resolution.type !== 'target')
    {
      console.error(formatCliResumeError(resolution))
      process.exit(1)
    }

    resumeSessionId = resolution.session.id
    workspace = resolution.session.cwd
  }

  // a deny in a file nobody can parse is unknown, so do not start w/o it
  try
  {
    assertCoralConfigReadable(workspace)
  }
  catch (error)
  {
    console.error(
      `Cannot start Coral: ${sanitizeUntrustedText(toErrorMessage(error))}`
    )
    process.exitCode = 1
    return
  }

  // a dumb terminal cannot perform the cursor movement a redrawn screen needs
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    process.env.TERM === 'dumb'
  )
  {
    console.error(
      'Interactive Coral requires terminal stdin and stdout. Use coral exec -m <model> "prompt" or --prompt-file - for pipelines.'
    )
    process.exitCode = 1
    return
  }
  if (rebindSession && resumeSessionId)
  {
    try
    {
      const moved = rebindSessionCwd(
        resumeSessionId,
        cwd,
        rebindSession.updatedAt
      )
      if (!moved)
      {
        console.error(
          `Cannot move session ${resumeSessionId} to ${cwd}: session not found.`
        )
        process.exitCode = 1
        return
      }
    }
    catch (error)
    {
      console.error(
        `Cannot move session ${resumeSessionId} to ${cwd}: ${sanitizeUntrustedText(toErrorMessage(error))}`
      )
      process.exitCode = 1
      return
    }
    console.error(
      `Moved session ${resumeSessionId} from missing directory ${sanitizeUntrustedText(rebindSession.from)} to ${sanitizeUntrustedText(cwd)}.`
    )
  }
  // loaded last, since session listing & resume errors need none of them
  const { createElement, render, App } = await loadInteractiveRuntime()
  let stdin: NodeJS.ReadStream = process.stdin
  if (!themeChosen)
  {
    const background = await askLightBackground(stdin, process.stdout)
    if (background.light) setTheme(DEFAULT_LIGHT_THEME)
    stdin = background.stdin
  }
  releaseClosedOutput?.()
  const exitCode = launchCliApp(
    {
      model: opts.model,
      cwd,
      initialPrompt: opts.prompt,
      host: opts.host,
      think: opts.think ?? true,
      thinking: opts.thinking,
      yolo: opts.yolo ?? false,
      resumeSessionId,
    },
    (props) =>
    {
      const app = render(createElement(App, props), {
        stdin: tapTerminalControls(stdin),
        exitOnCtrlC: false,
        // kitty keyboard protocol is opt-in; the tokenizer learns CSI-u
        // shapes independently (src/tui/input/keypress.ts)
        kittyKeyboard: kittyKeyboardOptIn() ? { mode: 'enabled' } : undefined,
      })
      // Ink prints an error thrown while rendering & then ends as if all was well
      app.waitUntilExit().catch(() =>
      {
        process.exitCode ||= 1
      })
    },
    (message) => console.error(message)
  )

  if (exitCode !== 0) process.exitCode = exitCode
}
