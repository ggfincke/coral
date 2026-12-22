// tests/scripts/eval/check-runner.ts
// run model-written code inside an OS sandbox & prove that the sandbox denies

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { access, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'

const TIME_LIMIT_MS = 30_000
const OUTPUT_LIMIT_BYTES = 1024 * 1024

// runaway code must not push the loaded model out of memory
const HEAP_LIMIT = '--max-old-space-size=512'

// the sandbox itself failed, so nothing was learned about the model's code
export class SandboxError extends Error
{}

export interface ProcessResult
{
  // null when a limit or a signal ended the process
  code: number | null
  stdout: string
  stderr: string
  // what the process wrote to fd 3, which stray console output cannot reach
  report: string
  // set when the runner killed the process
  limit?: 'time limit' | 'output limit'
}

interface Command
{
  command: string
  args: string[]
}

// what one sandbox exposes; every path is a realpath
interface SandboxPaths
{
  node: string
  // read-only, so code under check cannot rewrite a locked test
  workspace: string
  // the only writable directory, removed after the run
  scratch: string
}

// the root is an empty read-only tmpfs, so any path not bound here is absent
function linuxSandbox(paths: SandboxPaths): Command
{
  const systemDirs = ['/bin', '/lib', '/lib64'].flatMap((dir) => [
    '--ro-bind-try',
    dir,
    dir,
  ])
  return {
    command: 'bwrap',
    args: [
      '--unshare-all',
      '--new-session',
      '--die-with-parent',
      ...['--cap-drop', 'ALL'],
      ...['--ro-bind', '/usr', '/usr'],
      ...systemDirs,
      ...['--proc', '/proc'],
      ...['--dev', '/dev'],
      ...['--ro-bind', paths.node, paths.node],
      ...['--ro-bind', paths.workspace, paths.workspace],
      ...['--bind', paths.scratch, paths.scratch],
      ...['--remount-ro', '/'],
      ...['--chdir', paths.workspace],
      '--',
    ],
  }
}

function ancestors(path: string): string[]
{
  const parent = dirname(path)
  return parent === path ? [] : [parent, ...ancestors(parent)]
}

// deny by default; forks stay denied too, so no child can outlive a limit
function macSandbox(paths: SandboxPaths): Command
{
  const { node, workspace, scratch } = paths
  const rule = (allow: string, kind: string, entries: string[]) =>
    `(allow ${allow} ${entries.map((path) => `(${kind} ${JSON.stringify(path)})`).join(' ')})`
  // a Homebrew node links libraries from its own prefix
  const brew = /^(.+)\/Cellar\//.exec(node)?.[1]
  const libraries = brew ? [`${brew}/Cellar`, `${brew}/opt`] : []
  const profile = [
    '(version 1)',
    '(deny default)',
    '(allow sysctl-read)',
    rule('process-exec', 'literal', ['/bin/sh', '/bin/bash', node]),
    rule('file-read*', 'literal', [
      '/',
      '/bin/sh',
      '/bin/bash',
      '/private/var/select/sh',
      '/dev/null',
      '/dev/random',
      '/dev/urandom',
      node,
    ]),
    rule('file-read*', 'subpath', [
      '/usr/lib',
      '/usr/share',
      '/System/Library',
      '/System/Volumes/Preboot/Cryptexes',
      ...libraries,
      workspace,
      scratch,
    ]),
    // node resolves a module path one parent directory at a time
    rule('file-read-metadata', 'literal', [
      ...new Set([node, workspace, scratch].flatMap(ancestors)),
    ]),
    rule('file-write*', 'subpath', [scratch]),
    rule('file-write-data', 'literal', ['/dev/null']),
  ]
  return { command: 'sandbox-exec', args: ['-p', profile.join('\n')] }
}

function sandboxFor(paths: SandboxPaths): Command
{
  if (process.platform === 'linux') return linuxSandbox(paths)
  if (process.platform === 'darwin') return macSandbox(paths)
  throw new SandboxError(`no sandbox is supported on ${process.platform}`)
}

function killGroup(leader: number | undefined): void
{
  if (leader === undefined) return
  try
  {
    process.kill(-leader, 'SIGKILL')
  }
  catch
  {
    // the group already exited
  }
}

// run one process in its own group & kill the group at either limit
function runLimited(
  { command, args }: Command,
  cwd: string,
  scratch: string
): Promise<ProcessResult>
{
  return new Promise((resolve, reject) =>
  {
    // a bare environment keeps API keys & NODE_* settings out of the child, &
    // a Homebrew node exits when it cannot read its own OpenSSL config
    const env = {
      PATH: '/usr/bin:/bin',
      HOME: scratch,
      TMPDIR: scratch,
      OPENSSL_CONF: '/dev/null',
    }
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    })
    const result = { stdout: '', stderr: '', report: '' }
    let limit: ProcessResult['limit']
    let bytes = 0
    const stop = (reason: ProcessResult['limit']) =>
    {
      limit ??= reason
      killGroup(child.pid)
    }
    const timer = setTimeout(() => stop('time limit'), TIME_LIMIT_MS)
    const collect = (stream: Readable, name: keyof typeof result) =>
      stream.setEncoding('utf-8').on('data', (chunk: string) =>
      {
        bytes += Buffer.byteLength(chunk)
        if (bytes > OUTPUT_LIMIT_BYTES) stop('output limit')
        else result[name] += chunk
      })
    collect(child.stdout!, 'stdout')
    collect(child.stderr!, 'stderr')
    collect(child.stdio[3] as Readable, 'report')
    child.on('error', (err) =>
    {
      clearTimeout(timer)
      reject(new SandboxError(`cannot start ${command}: ${err.message}`))
    })
    child.on('close', (code) =>
    {
      clearTimeout(timer)
      resolve({ ...result, code: limit ? null : code, limit })
    })
  })
}

const STARTED = 'started\n'

// run node in the sandbox. the shell reports on fd 3 before node starts, so a
// sandbox that failed to launch is told apart from failing code
async function launchSandboxed(
  dir: string,
  args: string[]
): Promise<ProcessResult>
{
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'coral-check-')))
  try
  {
    const workspace = await realpath(dir)
    const node = await realpath(process.execPath)
    const sandbox = sandboxFor({ node, workspace, scratch })
    const script = 'echo started >&3; exec "$0" "$@"'
    const result = await runLimited(
      {
        command: sandbox.command,
        args: [
          ...sandbox.args,
          ...['/bin/sh', '-c', script],
          ...[node, HEAP_LIMIT, ...args],
        ],
      },
      workspace,
      scratch
    )
    if (!result.report.startsWith(STARTED))
    {
      throw new SandboxError(
        `${sandbox.command} did not start: ${result.stderr.trim().slice(0, 300) || `exit ${result.code}`}`
      )
    }
    return { ...result, report: result.report.slice(STARTED.length) }
  }
  finally
  {
    await rm(scratch, { recursive: true, force: true })
  }
}

// try each forbidden action & print the ones that worked
const PROBE = `
import { readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
const [port, homeFile, ...targets] = process.argv.slice(1)
const worked = []
const attempt = (name, action) => { try { action(); worked.push(name) } catch {} }
attempt('reading a home file', () => readFileSync(homeFile))
for (const target of targets) attempt('writing outside scratch', () => writeFileSync(target, 'x'))
const socket = connect(Number(port), '127.0.0.1')
const finish = () => { socket.destroy(); console.log(JSON.stringify(worked)) }
socket.on('connect', () => { worked.push('network access'); finish() })
socket.on('error', finish)
`

// pick a small existing file, so the probe never has to write to the home
async function readableHomeFile(): Promise<string>
{
  const home = userInfo().homedir
  for (const entry of await readdir(home, { withFileTypes: true }))
  {
    const path = join(home, entry.name)
    if (!entry.isFile()) continue
    const { size } = await stat(path)
    if (size === 0 || size > OUTPUT_LIMIT_BYTES) continue
    const readable = await access(path, constants.R_OK).then(
      () => true,
      () => false
    )
    if (readable) return path
  }
  throw new SandboxError('no readable home file to test the sandbox with')
}

// run the probe w/o the sandbox first: a denial only counts when the same
// action works outside
async function probeSandbox(): Promise<void>
{
  const dir = await mkdtemp(join(tmpdir(), 'coral-probe-'))
  const outside = join(tmpdir(), `coral-probe-${randomUUID()}`)
  const server = createServer((socket) => socket.destroy())
  try
  {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as AddressInfo
    const targets = [outside, join(dir, 'probe')]
    const args = [
      ...['--input-type=module', '-e', PROBE],
      ...['--', String(port), await readableHomeFile(), ...targets],
    ]
    const open = await runLimited({ command: process.execPath, args }, dir, dir)
    if (JSON.parse(open.stdout).length !== 4)
    {
      throw new SandboxError(`sandbox probe is broken: ${open.stdout.trim()}`)
    }
    for (const target of targets) await rm(target)
    const { stdout, stderr } = await launchSandboxed(dir, args)
    const written = targets.some((target) => existsSync(target))
    if (stdout.trim() !== '[]' || written)
    {
      throw new SandboxError(
        `sandbox allowed or broke on: ${(stdout.trim() || stderr.trim()).slice(0, 300)}`
      )
    }
  }
  finally
  {
    server.close()
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
}

let proof: Promise<void> | undefined

// prove once per process that network, outside writes & home reads are denied;
// rejects w/ a SandboxError when they are not or no sandbox can start
export function proveSandbox(): Promise<void>
{
  proof ??= probeSandbox()
  return proof
}

// how a process that did not exit 0 ended, for a grade detail
export function describeExit({ code, limit }: ProcessResult): string
{
  if (limit) return `hit the ${limit}`
  return code === null ? 'was killed' : `exited ${code}`
}

// run node on untrusted code in dir. there is no unsandboxed fallback
export async function runSandboxed(
  dir: string,
  args: string[]
): Promise<ProcessResult>
{
  await proveSandbox()
  return launchSandboxed(dir, args)
}
