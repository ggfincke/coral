// src/config/memory-budget.ts
// detect the memory pool & hardware that bound the model's context window

import { totalmem } from 'node:os'
import {
  execFileCommand,
  type ChildProcessFailure,
  type ChildProcessResult,
} from '../utils/process.js'

const MiB = 1024 ** 2

// keep a missing or wedged driver from stalling context resolution
const PROBE_TIMEOUT_MS = 2_000
// a driver that has to wake up gets one longer try
const SLOW_PROBE_TIMEOUT_MS = 8_000

export type MemoryKind = 'unified' | 'discrete'

export interface MemoryBudget
{
  kind: MemoryKind
  totalBytes: number
  // per-GPU VRAM for discrete hosts, in nvidia-smi row order
  gpuBytes?: number[]
  // names of the NVIDIA GPUs behind discrete memory
  gpu?: string
  // why VRAM could not be read, which leaves system RAM as a guess
  probeFailure?: string
}

// the hardware a context measurement is only valid on
export interface MachineIdentity
{
  // process.platform and process.arch
  platform: string
  arch: string
  memoryKind: MemoryKind
  // total VRAM across GPUs, or system RAM on unified memory
  memoryBytes: number
  // NVIDIA GPU names joined by commas, or the Mac chip; empty when unknown
  gpu: string
}

let memoryBudget: Promise<MemoryBudget> | undefined
// a tool that hung through the long try gets only the short one from then on
let slowProbeSpent = false
let macChip: Promise<string> | undefined

// probe once per process since GPU memory does not change mid-session. a failed
// probe is asked again by the next session, so one hiccup does not stick
export function resolveMemoryBudget(): Promise<MemoryBudget>
{
  memoryBudget ??= detectMemoryBudget().then((budget) =>
  {
    if (budget.probeFailure) memoryBudget = undefined
    return budget
  })
  return memoryBudget
}

// prefer total NVIDIA VRAM, falling back to system RAM for unified memory or
// GPUs nvidia-smi cannot see
async function detectMemoryBudget(): Promise<MemoryBudget>
{
  const unified: MemoryBudget = { kind: 'unified', totalBytes: totalmem() }
  if (process.platform === 'darwin') return unified

  const result = await queryNvidiaMemory()
  if (!result.ok)
  {
    // no tool means no NVIDIA GPU, while anything else leaves that open
    return result.code === 'ENOENT'
      ? unified
      : { ...unified, probeFailure: describeProbeFailure(result) }
  }

  // sum every GPU since Ollama splits layers across them
  let totalMiB = 0
  const gpuBytes: number[] = []
  const names: string[] = []
  for (const raw of result.stdout.split('\n'))
  {
    const line = raw.trim()
    if (!line) continue
    const comma = line.indexOf(',')
    const amount = (comma === -1 ? line : line.slice(0, comma)).trim()
    if (!/^\d+$/.test(amount)) continue
    const value = Number(amount)
    if (value <= 0) continue
    totalMiB += value
    gpuBytes.push(value * MiB)
    const name = comma === -1 ? '' : line.slice(comma + 1).trim()
    if (name) names.push(name)
  }

  return totalMiB > 0
    ? {
        kind: 'discrete',
        totalBytes: totalMiB * MiB,
        gpuBytes,
        gpu: names.join(', '),
      }
    : unified
}

// an exit code is an answer, so only a timeout is worth a second, longer try
async function queryNvidiaMemory(): Promise<ChildProcessResult>
{
  const query = (timeout: number) =>
    execFileCommand(
      'nvidia-smi',
      ['--query-gpu=memory.total,name', '--format=csv,noheader,nounits'],
      { timeout }
    )
  const result = await query(PROBE_TIMEOUT_MS)
  if (result.ok || !result.signal || slowProbeSpent) return result
  slowProbeSpent = true
  return query(SLOW_PROBE_TIMEOUT_MS)
}

function describeProbeFailure(failure: ChildProcessFailure): string
{
  if (failure.signal) return 'nvidia-smi did not answer'
  return typeof failure.code === 'number'
    ? `nvidia-smi failed with exit code ${failure.code}`
    : `nvidia-smi could not run (${failure.code ?? 'unknown error'})`
}

// name the hardware behind a memory budget. the Mac chip costs a process, so
// call this only when a calibration record is read or written
export async function resolveMachineIdentity(
  memory: MemoryBudget
): Promise<MachineIdentity>
{
  let gpu = memory.gpu
  if (gpu === undefined && process.platform === 'darwin')
  {
    macChip ??= detectMacChip()
    gpu = await macChip
  }
  return {
    platform: process.platform,
    arch: process.arch,
    memoryKind: memory.kind,
    memoryBytes: memory.totalBytes,
    gpu: gpu ?? '',
  }
}

async function detectMacChip(): Promise<string>
{
  const result = await execFileCommand(
    'sysctl',
    ['-n', 'machdep.cpu.brand_string'],
    { timeout: PROBE_TIMEOUT_MS }
  )
  return result.ok ? result.stdout.trim() : ''
}
