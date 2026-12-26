#!/usr/bin/env node
// src/cli/main.tsx
// dispatch parsed commands through separate lazy execution paths

import { onClosedOutput } from './closed-output.js'

const MIN_NODE_MAJOR = 24

// ! older Node versions start fine & then crash inside the native SQLite module
if (parseInt(process.versions.node, 10) < MIN_NODE_MAJOR)
{
  console.error(
    `Coral needs Node ${MIN_NODE_MAJOR} or newer; this is ${process.versions.node}`
  )
  process.exitCode = 1
}
else
{
  try
  {
    await runCli(process.argv.slice(2))
  }
  catch (error)
  {
    const { toErrorMessage } = await import('../utils/errors.js')
    const { sanitizeUntrustedText } = await import('../utils/untrusted-text.js')
    console.error(
      `Cannot start Coral: ${sanitizeUntrustedText(toErrorMessage(error))}`
    )
    process.exitCode = 1
  }
}

// every other module loads in here, so the version check runs before it & a
// failed import is reported like any other startup error
async function runCli(argv: string[]): Promise<void>
{
  // jobs owns its own Commander program, per-subcommand --cwd, and the internal
  // supervisor/worker entrypoints, so it dispatches before shared parsing
  if (argv[0] === 'jobs')
  {
    const { runJobsCli } = await import('./jobs.js')
    process.exitCode = await runJobsCli(argv.slice(1))
    return
  }
  // `coral --help | head -1` ends w/ the command's own exit code, not a crash;
  // commands w/ work to stop or their own stream handling release this first
  const releaseClosedOutput = onClosedOutput(
    [process.stdout, process.stderr],
    () =>
    {}
  )
  const { parseCliArgs } = await import('./args.js')
  const parsed = parseCliArgs(argv)
  if (parsed.kind === 'exit') process.exitCode = parsed.code
  else if (parsed.kind === 'skills')
  {
    const { runSkillsCli } = await import('./skills.js')
    process.exitCode = runSkillsCli(parsed.action, parsed.options)
  }
  else if (parsed.kind === 'acp')
  {
    releaseClosedOutput()
    const { runAcpCli } = await import('./acp.js')
    process.exitCode = await runAcpCli(parsed.options)
  }
  else if (parsed.kind === 'models')
  {
    const { runModelsCli } = await import('./models.js')
    process.exitCode = await runModelsCli(parsed.options)
  }
  else if (parsed.kind === 'calibrate')
  {
    releaseClosedOutput()
    const { runCalibrateCli } = await import('./calibrate.js')
    process.exitCode = await runCalibrateCli(parsed.options)
  }
  else if (parsed.kind === 'exec')
  {
    releaseClosedOutput()
    const { runExecCli } = await import('./exec.js')
    process.exitCode = await runExecCli(parsed.options)
  }
  else
  {
    const { runInteractiveCli } = await import('./interactive.js')
    await runInteractiveCli(parsed.options, releaseClosedOutput)
  }
}
