// src/mcp/trust.ts
// persisted MCP launch fingerprints

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { coralHomePath } from '../utils/coral-home.js'
import { isPlainObject } from '../utils/guards.js'
import { readJsonObjectFile, writeJsonFile } from '../utils/json.js'

const TRUST_FILE_VERSION = 1
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const SERVER_ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/

export interface McpLaunchDescriptor
{
  alias: string
  command: string
  executable: string
  args: string[]
  launchCwd: string
  env?: Record<string, string>
  passEnv: string[]
  enabledTools: string[]
  yoloTools: string[]
}

interface McpTrustEntry
{
  fingerprint: string
  approvedAt: string
}

interface McpTrustSidecar extends McpTrustEntry
{
  version: number
  alias: string
}

// one record per approved launch, so approving a server under one PATH does not
// revoke the approval it has under another
function trustSidecarPath(alias: string, fingerprint: string): string
{
  return join(coralHomePath('mcp-trust.d'), `${alias}.${fingerprint}.json`)
}

// single record per alias, as written up to v0.18
function legacySidecarPath(alias: string): string
{
  return join(coralHomePath('mcp-trust.d'), `${alias}.json`)
}

function isTrustEntry(value: unknown): value is McpTrustEntry
{
  return (
    isPlainObject(value) &&
    typeof value.fingerprint === 'string' &&
    FINGERPRINT_PATTERN.test(value.fingerprint) &&
    typeof value.approvedAt === 'string'
  )
}

function isTrustSidecar(
  value: unknown,
  alias: string
): value is McpTrustSidecar
{
  return (
    isPlainObject(value) &&
    value.version === TRUST_FILE_VERSION &&
    value.alias === alias &&
    isTrustEntry(value)
  )
}

// a missing, unreadable, or invalid sidecar leaves the launch untrusted
function sidecarApproves(
  path: string,
  alias: string,
  fingerprint: string
): boolean
{
  const value = readJsonObjectFile(path)
  return isTrustSidecar(value, alias) && value.fingerprint === fingerprint
}

export function fingerprintMcpLaunch(descriptor: McpLaunchDescriptor): string
{
  // omit empty env so existing trusted launches keep their hash
  const envEntries = descriptor.env
    ? Object.entries(descriptor.env).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0
      )
    : []
  const payload = {
    version: TRUST_FILE_VERSION,
    alias: descriptor.alias,
    command: descriptor.command,
    executable: descriptor.executable,
    args: descriptor.args,
    launchCwd: descriptor.launchCwd,
    ...(envEntries.length > 0 ? { env: Object.fromEntries(envEntries) } : {}),
    passEnv: [...descriptor.passEnv].sort(),
    enabledTools: [...descriptor.enabledTools].sort(),
    ...(descriptor.yoloTools.length > 0
      ? { yoloTools: [...descriptor.yoloTools].sort() }
      : {}),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function isMcpLaunchTrusted(descriptor: McpLaunchDescriptor): boolean
{
  const { alias } = descriptor
  if (!SERVER_ALIAS_PATTERN.test(alias)) return false
  const fingerprint = fingerprintMcpLaunch(descriptor)
  return [trustSidecarPath(alias, fingerprint), legacySidecarPath(alias)].some(
    (path) => sidecarApproves(path, alias, fingerprint)
  )
}

export function trustMcpLaunch(descriptor: McpLaunchDescriptor): void
{
  if (!SERVER_ALIAS_PATTERN.test(descriptor.alias))
  {
    throw new Error('Invalid MCP server alias')
  }
  const fingerprint = fingerprintMcpLaunch(descriptor)
  const sidecar: McpTrustSidecar = {
    version: TRUST_FILE_VERSION,
    alias: descriptor.alias,
    fingerprint,
    approvedAt: new Date().toISOString(),
  }
  writeJsonFile(trustSidecarPath(descriptor.alias, fingerprint), sidecar)
}
