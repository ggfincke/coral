// src/config/memory-budget.ts
// detect the memory pool & hardware that bound the model's context window

import { totalmem } from 'node:os'
import { execFileCommand } from '../utils/process.js'

const MiB = 1024 ** 2

// keep a missing or wedged driver from stalling context resolution
const PROBE_TIMEOUT_MS = 2_000

export type MemoryKind = 'unified' | 'discrete'

export interface MemoryBudget
{
  kind: MemoryKind
  totalBytes: number
  // names of the NVIDIA GPUs behind discrete memory
  gpu?: string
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
let macChip: Promise<string> | undefined

// probe once per process since GPU memory does not change mid-session
export function resolveMemoryBudget(): Promise<MemoryBudget>
{
  memoryBudget ??= detectMemoryBudget()
  return memoryBudget
}

// prefer total NVIDIA VRAM, falling back to system RAM for unified memory or
// GPUs nvidia-smi cannot see
async function detectMemoryBudget(): Promise<MemoryBudget>
{
  const unified: MemoryBudget = { kind: 'unified', totalBytes: totalmem() }
  if (process.platform === 'darwin') return unified

  const result = await execFileCommand(
    'nvidia-smi',
    ['--query-gpu=memory.total,name', '--format=csv,noheader,nounits'],
    { timeout: PROBE_TIMEOUT_MS }
  )
  if (!result.ok) return unified

  // sum every GPU since Ollama splits layers across them
  let totalMiB = 0
  const names: string[] = []
  for (const line of result.stdout.split('\n'))
  {
    const value = Number.parseInt(line.trim(), 10)
    if (!Number.isFinite(value) || value <= 0) continue
    totalMiB += value
    names.push(line.slice(line.indexOf(',') + 1).trim())
  }

  return totalMiB > 0
    ? {
        kind: 'discrete',
        totalBytes: totalMiB * MiB,
        gpu: names.join(', '),
      }
    : unified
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
