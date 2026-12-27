// src/acp/persistence.ts
// capture a complete native snapshot before acknowledging a provider turn

import type { Agent } from '../agent/agent.js'
import type { SessionLeaseOwnership } from '../session/lease.js'
import {
  derivedSessionTitle,
  keptSessionTitle,
  type ProviderSessionSaveInput,
} from '../session/store.js'
import type { SessionData } from '../session/types.js'
import { ellipsize } from '../utils/ellipsize.js'
import { sanitizeUntrustedLine } from '../utils/untrusted-text.js'

export type ProviderTurnSnapshotAgent = Pick<
  Agent,
  | 'exportUndoStateForPersistence'
  | 'getCompactionCount'
  | 'getCwd'
  | 'getLastCompactedAt'
  | 'getMessages'
  | 'getModel'
  | 'getTodos'
> &
  Partial<Pick<Agent, 'getSessionCost'>>

export function buildProviderTurnSaveInput(
  agent: ProviderTurnSnapshotAgent,
  previous: SessionData,
  lease: SessionLeaseOwnership,
  userGoal?: string
): ProviderSessionSaveInput
{
  const messages = agent.getMessages()
  const undoState = agent.exportUndoStateForPersistence()
  // a released turn leaves no user message and must not name an empty session
  const keptTitle = keptSessionTitle(previous.meta.title)
  const goalTitle =
    keptTitle === undefined &&
    userGoal &&
    !previous.messages.some((message) => message.role === 'user') &&
    messages.some((message) => message.role === 'user')
      ? ellipsize(sanitizeUntrustedLine(userGoal), 80)
      : undefined
  const snapshot = structuredClone({
    meta: {
      ...previous.meta,
      model: agent.getModel(),
      cwd: agent.getCwd(),
      title: keptTitle ?? (goalTitle || derivedSessionTitle(messages)),
      updatedAt: new Date().toISOString(),
      messageCount: messages.filter((message) => message.role !== 'system')
        .length,
      compactionCount: agent.getCompactionCount(),
      lastCompactedAt: agent.getLastCompactedAt() ?? undefined,
    },
    messages,
    sessionCost: agent.getSessionCost?.() ?? previous.sessionCost,
    todos: agent.getTodos(),
    ...undoState,
  })
  return { sessionId: previous.meta.id, lease, snapshot }
}
