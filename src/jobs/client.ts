// src/jobs/client.ts
// connect short-lived task controls to the authenticated background supervisor

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { toErrorMessage } from '../utils/errors.js'
import { assertJobsPlatform } from './process.js'
import {
  coralJobProcessArgs,
  jobProcessEnvironment,
  jobRuntimePaths,
  supervisorBuild,
} from './runtime.js'
import {
  isSupervisorOwnerGone,
  readSupervisorOwner,
  type SupervisorOwner,
} from './supervisor.js'
import type { JobRequest, JobResponse } from './types.js'

export function sendJobRequest(
  request: JobRequest,
  signal?: AbortSignal
): Promise<JobResponse>
{
  assertJobsPlatform()
  if (signal?.aborted) return Promise.reject(signal.reason)
  let owner: SupervisorOwner | undefined
  try
  {
    owner = readSupervisorOwner()
  }
  catch (error)
  {
    // the next supervisor replaces a damaged record, so this is not final
    return Promise.reject(error)
  }
  if (!owner)
    return Promise.reject(new Error('Task supervisor is not running.'))
  return new Promise((resolve, reject) =>
  {
    const socket = createConnection({ path: jobRuntimePaths().socket, signal })
    let text = ''
    let settled = false
    // multibyte characters may straddle chunk boundaries
    const decoder = new StringDecoder('utf8')
    socket.setTimeout(10_000, () =>
      socket.destroy(new Error('Task supervisor did not respond.'))
    )
    socket.once('connect', () =>
    {
      socket.write(`${JSON.stringify({ token: owner.token, request })}\n`)
    })
    socket.on('data', (chunk) =>
    {
      text += decoder.write(chunk)
      if (text.length > 32 * 1024 * 1024)
      {
        socket.destroy(new Error('Task response exceeds the control limit.'))
        return
      }
      if (!text.includes('\n') || settled) return
      try
      {
        const response = JSON.parse(
          text.slice(0, text.indexOf('\n'))
        ) as JobResponse
        if (typeof response.ok !== 'boolean')
          throw new Error('Invalid task-control response.')
        settled = true
        resolve(response)
        socket.end()
      }
      catch (error)
      {
        settled = true
        reject(error)
        socket.destroy()
      }
    })
    socket.once('error', (error) =>
    {
      if (!settled) reject(error)
    })
    socket.once('close', () =>
    {
      if (!settled)
        reject(new Error('Task supervisor disconnected before responding.'))
    })
  })
}

// cap silent relaunches in one wait window so a crashing loop cannot spin-spawn
const MAX_SUPERVISOR_LAUNCHES = 5

export async function ensureJobSupervisor(
  signal?: AbortSignal,
  options: { allowMismatchedBusy?: boolean } = {}
): Promise<void>
{
  assertJobsPlatform()
  const until = performance.now() + 30_000
  let lastError: unknown = new Error('Task supervisor is not running.')
  // a stopping or blocked supervisor exits shortly, so its refusal is retried
  // like an absent one and a replacement is launched once its owner is gone
  const ping = async () =>
  {
    let owner: SupervisorOwner | undefined
    try
    {
      owner = readSupervisorOwner()
    }
    catch (error)
    {
      lastError = error
      return undefined
    }
    const build = supervisorBuild()
    if (
      owner &&
      build !== undefined &&
      owner.build !== build &&
      !isSupervisorOwnerGone()
    )
    {
      const retire = await sendJobRequest(
        { action: 'retire_if_idle' },
        signal
      ).catch((error: unknown) =>
      {
        lastError = error
        return undefined
      })
      if (retire && !retire.ok)
      {
        const message = retire.error ?? 'Task supervisor version mismatch.'
        if (/stopping|restarting/i.test(message))
        {
          lastError = new Error(message)
          return undefined
        }
        if (!options.allowMismatchedBusy)
        {
          if (message === 'Invalid task request.')
          {
            throw new Error(
              `An older task supervisor (pid ${owner.pid}) is running and does not support live retirement. Wait for it to exit or stop it, then retry.`
            )
          }
          throw new Error(message)
        }
        // non-starting actions such as cancel must still reach a busy older supervisor
      }
      else
      {
        return undefined
      }
    }
    const response = await sendJobRequest({ action: 'ping' }, signal).catch(
      (error: unknown) =>
      {
        lastError = error
        return undefined
      }
    )
    if (response && !response.ok)
    {
      lastError = new Error(response.error ?? 'Task queue is blocked.')
      return undefined
    }
    return response
  }
  let launchLog: string | undefined
  let launchError: Error | undefined
  let launchFinished = false
  let launches = 0
  const removeLaunchLog = () =>
  {
    if (!launchLog) return
    const path = launchLog
    launchLog = undefined
    try
    {
      rmSync(path, { force: true })
    }
    catch
    {
      // best-effort cleanup; the control directory may already be gone
    }
  }
  // recovery may need several joined termination rounds; a live owner is never displaced
  const launchIfOwnerGone = () =>
  {
    if (launches >= MAX_SUPERVISOR_LAUNCHES || !isSupervisorOwnerGone()) return
    launches++
    const path = join(jobRuntimePaths().directory, `launch-${randomUUID()}.log`)
    const descriptor = openSync(path, 'wx', 0o600)
    launchLog = path
    try
    {
      const child = spawn(process.execPath, coralJobProcessArgs('_supervise'), {
        detached: true,
        stdio: ['ignore', descriptor, descriptor],
        env: jobProcessEnvironment(),
      })
      child.once('error', (error) =>
      {
        launchError = error
      })
      child.once('exit', () =>
      {
        launchFinished = true
      })
      child.unref()
    }
    finally
    {
      closeSync(descriptor)
    }
  }
  try
  {
    do
    {
      signal?.throwIfAborted()
      if (launchError) throw launchError
      if (await ping()) return
      signal?.throwIfAborted()
      if (!launchLog) launchIfOwnerGone()
      else if (launchFinished)
      {
        const diagnostics = readFileSync(launchLog, 'utf8').slice(-8192).trim()
        removeLaunchLog()
        if (diagnostics)
          throw new Error(`Task supervisor could not start: ${diagnostics}`)
        // it found the lock taken; launch again if that was only a brief check
        launchFinished = false
      }
      await delay(100, undefined, { signal })
    } while (performance.now() < until)
    throw unreachableSupervisor(lastError)
  }
  finally
  {
    removeLaunchLog()
  }
}

// a held lock w/o an answer usually means the supervisor runs in another
// container, which only the user can stop, so name it
function unreachableSupervisor(cause: unknown): unknown
{
  if (isSupervisorOwnerGone()) return cause
  let holder = 'Another process'
  try
  {
    const owner = readSupervisorOwner()
    if (owner)
      holder = `The task supervisor (pid ${owner.pid} on ${owner.host})`
  }
  catch
  {
    // the lock path below still identifies it
  }
  return new Error(
    `${holder} is running but cannot be reached from here: ${toErrorMessage(cause)}. If it runs in another container that shares this Coral folder, control tasks there or stop it first. It holds ${jobRuntimePaths().lock}.`
  )
}

function currentEnvironment(): Record<string, string>
{
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  )
}

export async function controlJob(
  request: Exclude<JobRequest, { action: 'ping' | 'retire_if_idle' }>,
  signal?: AbortSignal
): Promise<JobResponse>
{
  const startsWork = request.action === 'start' || request.action === 'resume'
  await ensureJobSupervisor(signal, { allowMismatchedBusy: !startsWork })
  // an abort stops the wait only; a sent request may already be accepted
  signal?.throwIfAborted()
  // starting or resuming runs the task with this shell's environment, not
  // whichever shell happened to launch the long-lived supervisor
  const response = await sendJobRequest(
    startsWork ? { ...request, environment: currentEnvironment() } : request
  )
  if (!response.ok) throw new Error(response.error ?? 'Task request failed.')
  return response
}
