/**
 * Single-session sidecar storage for `piEntryBindings` (`~/.proma/agent-sessions/<id>.pi-bindings.json`).
 *
 * Moving high-frequency, multi-megabyte `piEntryBindings` out of `agent-sessions.json` keeps
 * the hot session index small (~1.5-3 MB instead of ~8-10 MB) and prevents routine Pi turn
 * completions from rewriting the full session directory.
 */

import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentSessionMeta } from '@proma/shared'
import { getAgentSessionsDir } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function assertSafeSessionId(sessionId: string): string {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`Invalid session ID for Pi entry bindings: ${sessionId}`)
  }
  return sessionId
}

/**
 * Return the per-session sidecar path for `piEntryBindings`.
 */
export function getPersonalPiBindingsPath(sessionId: string, sessionsDir = getAgentSessionsDir()): string {
  return join(sessionsDir, `${assertSafeSessionId(sessionId)}.pi-bindings.json`)
}

function normalizeBindingsRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === 'string' && key && typeof value === 'string' && value) {
      out[key] = value
      count++
    }
  }
  return count > 0 ? out : undefined
}

/**
 * Read persisted `piEntryBindings` from the per-session sidecar file.
 * Returns `undefined` when absent or empty.
 */
export function readPersonalPiBindings(
  sessionId: string,
  sessionsDir = getAgentSessionsDir(),
): Record<string, string> | undefined {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId)) return undefined
  const filePath = getPersonalPiBindingsPath(sessionId, sessionsDir)
  if (!existsSync(filePath)) return undefined
  const parsed = readJsonFileSafe<unknown>(filePath)
  return normalizeBindingsRecord(parsed)
}

/**
 * Write (or remove when empty/undefined) the per-session `piEntryBindings` sidecar file.
 * Uses compact atomic JSON without `.bak` (sidecar is small and regenerable/per-session).
 */
export function writePersonalPiBindings(
  sessionId: string,
  bindings: Record<string, string> | undefined,
  sessionsDir = getAgentSessionsDir(),
): Record<string, string> | undefined {
  const normalized = normalizeBindingsRecord(bindings)
  const filePath = getPersonalPiBindingsPath(sessionId, sessionsDir)
  if (!normalized) {
    deletePersonalPiBindings(sessionId, sessionsDir)
    return undefined
  }
  writeJsonFileAtomic(filePath, normalized, true, { compact: true })
  return normalized
}

/**
 * Merge incremental `piEntryBindings` into the per-session sidecar (and optional legacy inline map).
 */
export function mergePersonalPiBindings(
  sessionId: string,
  incoming: Record<string, string>,
  inlineFallback?: Record<string, string>,
  sessionsDir = getAgentSessionsDir(),
): Record<string, string> | undefined {
  const existing = readPersonalPiBindings(sessionId, sessionsDir) ?? normalizeBindingsRecord(inlineFallback)
  return writePersonalPiBindings(sessionId, { ...(existing ?? {}), ...incoming }, sessionsDir)
}

/**
 * Delete the per-session `piEntryBindings` sidecar file (and any stray `.tmp`/`.bak`).
 */
export function deletePersonalPiBindings(sessionId: string, sessionsDir = getAgentSessionsDir()): void {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId)) return
  const filePath = getPersonalPiBindingsPath(sessionId, sessionsDir)
  for (const candidate of [filePath, `${filePath}.tmp`, `${filePath}.bak`]) {
    try {
      rmSync(candidate, { force: true })
    } catch {
      // Best-effort cleanup for sidecar files.
    }
  }
}

/**
 * Migrate any inline `piEntryBindings` embedded in `agent-sessions.json` entries into
 * per-session sidecar files and strip them from the in-memory session objects.
 *
 * Returns the number of sessions whose inline bindings were migrated/stripped.
 */
export function migrateInlinePiBindingsToSidecar(
  sessions: AgentSessionMeta[],
  sessionsDir = getAgentSessionsDir(),
): number {
  let migrated = 0
  for (const session of sessions) {
    if (!Object.prototype.hasOwnProperty.call(session, 'piEntryBindings')) continue
    const inline = normalizeBindingsRecord(session.piEntryBindings)
    if (inline && SAFE_SESSION_ID_PATTERN.test(session.id)) {
      const existing = readPersonalPiBindings(session.id, sessionsDir)
      // Preserve any newer sidecar entries while backfilling legacy inline keys.
      const merged = existing ? { ...inline, ...existing } : inline
      writePersonalPiBindings(session.id, merged, sessionsDir)
    }
    delete session.piEntryBindings
    migrated++
  }
  return migrated
}

/**
 * Strip heavy main-process-only fields (`piEntryBindings`, `delegationGoal`, `piSessionFile`)
 * before sending session metadata lists to renderer processes over Electron IPC.
 */
export function slimSessionMetaForRenderer(session: AgentSessionMeta): AgentSessionMeta {
  const {
    piEntryBindings: _piEntryBindings,
    delegationGoal: _delegationGoal,
    piSessionFile: _piSessionFile,
    ...slim
  } = session
  return slim
}

export function slimSessionListForRenderer(sessions: AgentSessionMeta[]): AgentSessionMeta[] {
  return sessions.map(slimSessionMetaForRenderer)
}
