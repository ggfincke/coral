// src/config/startup-model.ts
// local model that new sessions start with

import { isPlainObject } from '../utils/guards.js'
import { loadUserConfig } from './project-config.js'

const BUILT_IN_STARTUP_MODEL = 'orcarouter/Qwen4-35B-A3B-abliterated:latest'

// user-only ollama.defaultModel, so each machine can prefer its own model
export function resolveStartupModel(): string
{
  const raw = loadUserConfig().ollama
  const value = isPlainObject(raw) ? raw.defaultModel : undefined
  const name = typeof value === 'string' ? value.trim() : ''
  return name || BUILT_IN_STARTUP_MODEL
}
