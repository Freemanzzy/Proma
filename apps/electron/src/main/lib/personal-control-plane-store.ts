import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type {
  PersonalControlPlaneState,
  PersonalControlPlaneUpdateInput,
} from '../../types/personal-control-plane'
import { getConfigDir } from './config-paths'
import { openRegularFileSync } from './personal-safe-file-read'

export const CONTROL_PLANE_STATE_FILENAME = 'personal-control-plane.json'
export const MAX_CONTROL_PLANE_KEY_LENGTH = 200
export const MAX_PINNED_SESSIONS = 12
export const MAX_DISMISSED_REVIEW_KEYS = 500
export const MAX_LINKED_NODES = 200
export const MAX_LINKED_SESSIONS_PER_NODE = 20
const MAX_STATE_FILE_BYTES = 1024 * 1024
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/
const NODE_KEY_SEPARATOR = '::'

export interface PersonalControlPlaneStoreOptions {
  now?: () => number
  log?: (message: string) => void
}

export interface PersonalControlPlaneStore {
  getState(): PersonalControlPlaneState
  updateState(input: PersonalControlPlaneUpdateInput): PersonalControlPlaneState
}

function createEmptyState(): PersonalControlPlaneState {
  return {
    version: 1,
    dismissedReviewKeys: {},
    pinnedSessionIds: [],
  }
}

function cloneState(state: PersonalControlPlaneState): PersonalControlPlaneState {
  const dismissedReviewKeys: Record<string, number> = {}
  for (const [k, v] of Object.entries(state.dismissedReviewKeys)) {
    if (!FORBIDDEN_KEYS.has(k)) dismissedReviewKeys[k] = v
  }
  const cloned: PersonalControlPlaneState = {
    version: 1,
    dismissedReviewKeys,
    pinnedSessionIds: [...state.pinnedSessionIds],
  }
  if (state.linkedNodeSessions && typeof state.linkedNodeSessions === 'object' && !Array.isArray(state.linkedNodeSessions)) {
    const linkedNodeSessions: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(state.linkedNodeSessions)) {
      if (FORBIDDEN_KEYS.has(k) || !Array.isArray(v) || v.length === 0) continue
      linkedNodeSessions[k] = [...v]
    }
    if (Object.keys(linkedNodeSessions).length > 0) {
      cloned.linkedNodeSessions = linkedNodeSessions
    }
  }
  return cloned
}

function validateKey(key: unknown, label = 'key'): string {
  if (typeof key !== 'string') {
    throw new Error(`无效的 ${label}：必须是字符串`)
  }
  if (key.length === 0 || key.trim().length === 0) {
    throw new Error(`无效的 ${label}：不能为空`)
  }
  if (key.length > MAX_CONTROL_PLANE_KEY_LENGTH) {
    throw new Error(`无效的 ${label}：长度不能超过 ${MAX_CONTROL_PLANE_KEY_LENGTH}`)
  }
  if (CONTROL_CHAR_REGEX.test(key)) {
    throw new Error(`无效的 ${label}：不能包含控制字符`)
  }
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`无效的 ${label}：禁止使用保留键名`)
  }
  return key
}

export function validateNodeKey(nodeKey: unknown): string {
  const valid = validateKey(nodeKey, 'nodeKey')
  const parts = valid.split(NODE_KEY_SEPARATOR)
  if (parts.length !== 2) {
    throw new Error('无效的 nodeKey：必须按 "::" 恰好拆分为两段')
  }
  for (const part of parts) {
    const trimmed = part.trim()
    if (trimmed.length === 0) {
      throw new Error('无效的 nodeKey：分段不能为空')
    }
    if (FORBIDDEN_KEYS.has(part) || FORBIDDEN_KEYS.has(trimmed)) {
      throw new Error('无效的 nodeKey：分段禁止使用保留键名')
    }
  }
  return valid
}

function pruneLinkedNodeSessions(
  entries: Array<[string, string[]]>,
): Record<string, string[]> | undefined {
  const dedup = new Map<string, string[]>()
  for (const [rawKey, rawList] of entries) {
    if (FORBIDDEN_KEYS.has(rawKey)) continue
    const seen = new Set<string>()
    const list: string[] = []
    for (const id of rawList) {
      if (!seen.has(id)) {
        seen.add(id)
        list.push(id)
        if (list.length >= MAX_LINKED_SESSIONS_PER_NODE) break
      }
    }
    if (list.length === 0) {
      dedup.delete(rawKey)
      continue
    }
    // 移至末尾，便于按最近更新顺序裁剪
    dedup.delete(rawKey)
    dedup.set(rawKey, list)
  }

  const ordered = [...dedup.entries()]
  const trimmed =
    ordered.length > MAX_LINKED_NODES
      ? ordered.slice(ordered.length - MAX_LINKED_NODES)
      : ordered
  if (trimmed.length === 0) return undefined

  const result: Record<string, string[]> = {}
  for (const [key, list] of trimmed) {
    result[key] = list
  }
  return result
}

function pruneDismissedKeys(entries: Array<[string, number]>): Record<string, number> {
  // 同一 key 去重时保留最新时间戳
  const dedup = new Map<string, number>()
  for (const [key, ts] of entries) {
    if (FORBIDDEN_KEYS.has(key)) continue
    const prev = dedup.get(key)
    if (prev === undefined || ts >= prev) dedup.set(key, ts)
  }

  const ordered = [...dedup.entries()].sort((a, b) => a[1] - b[1])
  const trimmed =
    ordered.length > MAX_DISMISSED_REVIEW_KEYS
      ? ordered.slice(ordered.length - MAX_DISMISSED_REVIEW_KEYS)
      : ordered

  const result: Record<string, number> = {}
  for (const [key, ts] of trimmed) {
    result[key] = ts
  }
  return result
}

function parsePersistedState(raw: unknown): PersonalControlPlaneState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('控制面状态文件根节点必须是对象')
  }
  const obj = raw as Record<string, unknown>
  if (obj.version !== 1) {
    throw new Error('控制面状态文件版本不受支持')
  }
  if (!obj.dismissedReviewKeys || typeof obj.dismissedReviewKeys !== 'object' || Array.isArray(obj.dismissedReviewKeys)) {
    throw new Error('dismissedReviewKeys 必须是对象')
  }
  if (!Array.isArray(obj.pinnedSessionIds)) {
    throw new Error('pinnedSessionIds 必须是数组')
  }

  const dismissedEntries: Array<[string, number]> = []
  for (const [key, value] of Object.entries(obj.dismissedReviewKeys as Record<string, unknown>)) {
    const validKey = validateKey(key, 'dismissedReviewKeys 键')
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('dismissedReviewKeys 时间戳必须是非负有限数字')
    }
    dismissedEntries.push([validKey, value])
  }

  const pinnedSet = new Set<string>()
  const pinnedSessionIds: string[] = []
  for (const item of obj.pinnedSessionIds) {
    const validId = validateKey(item, 'pinnedSessionIds 项')
    if (!pinnedSet.has(validId)) {
      pinnedSet.add(validId)
      pinnedSessionIds.push(validId)
    }
  }

  const parsed: PersonalControlPlaneState = {
    version: 1,
    dismissedReviewKeys: pruneDismissedKeys(dismissedEntries),
    pinnedSessionIds: pinnedSessionIds.slice(0, MAX_PINNED_SESSIONS),
  }

  if (obj.linkedNodeSessions !== undefined) {
    if (!obj.linkedNodeSessions || typeof obj.linkedNodeSessions !== 'object' || Array.isArray(obj.linkedNodeSessions)) {
      throw new Error('linkedNodeSessions 必须是对象')
    }
    const linkedEntries: Array<[string, string[]]> = []
    for (const [nodeKey, value] of Object.entries(obj.linkedNodeSessions as Record<string, unknown>)) {
      const validNodeKey = validateNodeKey(nodeKey)
      if (!Array.isArray(value)) {
        throw new Error('linkedNodeSessions 项必须是字符串数组')
      }
      const validSessionIds = value.map((item) => validateKey(item, 'linkedNodeSessions 项'))
      if (validSessionIds.length > 0) {
        linkedEntries.push([validNodeKey, validSessionIds])
      }
    }
    const pruned = pruneLinkedNodeSessions(linkedEntries)
    if (pruned) {
      parsed.linkedNodeSessions = pruned
    }
  }

  return parsed
}

function writeFileAtomic0600(filePath: string, content: string): void {
  const parent = dirname(filePath)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const stem = basename(filePath)

  let tmpPath: string | null = null
  let fd: number | null = null
  try {
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = join(parent, `.${stem}.proma-${randomBytes(12).toString('hex')}.tmp`)
      try {
        fd = openSync(candidate, 'wx', 0o600)
        tmpPath = candidate
        break
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') continue
        throw error
      }
    }
    if (fd === null || tmpPath === null) {
      throw new Error(`无法为控制面状态创建临时文件: ${filePath}`)
    }
    writeFileSync(fd, content, 'utf-8')
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tmpPath, filePath)
    tmpPath = null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    if (tmpPath !== null) {
      try { unlinkSync(tmpPath) } catch { /* best-effort cleanup */ }
    }
  }
}

export function createPersonalControlPlaneStore(
  filePath: string,
  options: PersonalControlPlaneStoreOptions = {},
): PersonalControlPlaneStore {
  const now = options.now ?? Date.now
  const log = options.log ?? ((msg: string) => console.warn(msg))

  let loaded = false
  let corrupted = false
  let corruptReason = ''
  let state: PersonalControlPlaneState = createEmptyState()

  function ensureLoaded(): void {
    if (loaded) return
    loaded = true

    let fd: number | undefined
    try {
      fd = openRegularFileSync(filePath)
      const stat = fstatSync(fd)
      if (stat.size > MAX_STATE_FILE_BYTES) {
        throw new Error(`控制面状态文件超过大小上限 (${MAX_STATE_FILE_BYTES} bytes)`)
      }
      const text = readFileSync(fd, 'utf-8')
      const parsed: unknown = JSON.parse(text)
      state = parsePersistedState(parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        state = createEmptyState()
        corrupted = false
        corruptReason = ''
        return
      }
      corrupted = true
      corruptReason = error instanceof Error ? error.message : String(error)
      state = createEmptyState()
      log(`WARN [控制面状态] 读取失败，已切换为只读空状态并拒绝覆盖原文件: ${corruptReason}`)
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
    }
  }

  return {
    getState(): PersonalControlPlaneState {
      ensureLoaded()
      return cloneState(state)
    },

    updateState(input: PersonalControlPlaneUpdateInput): PersonalControlPlaneState {
      ensureLoaded()
      if (corrupted) {
        throw new Error(`控制面状态文件已损坏，拒绝覆盖原文件（${corruptReason}）`)
      }
      if (!input || typeof input !== 'object') {
        throw new Error('无效的控制面状态更新请求')
      }

      const next = cloneState(state)

      switch (input.action) {
        case 'dismiss-review': {
          const key = validateKey((input as { key?: unknown }).key, 'key')
          const entries = Object.entries(next.dismissedReviewKeys)
          entries.push([key, now()])
          next.dismissedReviewKeys = pruneDismissedKeys(entries)
          break
        }
        case 'restore-review': {
          const key = validateKey((input as { key?: unknown }).key, 'key')
          delete next.dismissedReviewKeys[key]
          break
        }
        case 'toggle-pin-session': {
          const key = validateKey((input as { key?: unknown }).key, 'key')
          if (next.pinnedSessionIds.includes(key)) {
            next.pinnedSessionIds = next.pinnedSessionIds.filter((id) => id !== key)
          } else {
            next.pinnedSessionIds = [key, ...next.pinnedSessionIds].slice(0, MAX_PINNED_SESSIONS)
          }
          break
        }
        case 'link-node-session': {
          const nodeKey = validateNodeKey((input as { nodeKey?: unknown }).nodeKey)
          const sessionId = validateKey((input as { sessionId?: unknown }).sessionId, 'sessionId')
          const entries = Object.entries(next.linkedNodeSessions ?? {})
          const existing = next.linkedNodeSessions?.[nodeKey] ?? []
          entries.push([nodeKey, [sessionId, ...existing]])
          const pruned = pruneLinkedNodeSessions(entries)
          if (pruned) {
            next.linkedNodeSessions = pruned
          } else {
            delete next.linkedNodeSessions
          }
          break
        }
        case 'unlink-node-session': {
          const nodeKey = validateNodeKey((input as { nodeKey?: unknown }).nodeKey)
          const sessionId = validateKey((input as { sessionId?: unknown }).sessionId, 'sessionId')
          if (next.linkedNodeSessions?.[nodeKey]) {
            const remaining = next.linkedNodeSessions[nodeKey].filter((id) => id !== sessionId)
            if (remaining.length > 0) {
              next.linkedNodeSessions[nodeKey] = remaining
            } else {
              delete next.linkedNodeSessions[nodeKey]
            }
            if (Object.keys(next.linkedNodeSessions).length === 0) {
              delete next.linkedNodeSessions
            }
          }
          break
        }
        default:
          throw new Error(`不支持的控制面状态操作: ${String((input as { action?: unknown }).action)}`)
      }

      writeFileAtomic0600(filePath, JSON.stringify(next, null, 2))
      state = next
      return cloneState(state)
    },
  }
}

let defaultStore: PersonalControlPlaneStore | undefined

export function getDefaultPersonalControlPlaneStore(): PersonalControlPlaneStore {
  defaultStore ??= createPersonalControlPlaneStore(join(getConfigDir(), CONTROL_PLANE_STATE_FILENAME))
  return defaultStore
}

export function getPersonalControlPlaneState(): PersonalControlPlaneState {
  return getDefaultPersonalControlPlaneStore().getState()
}

export function updatePersonalControlPlaneState(input: PersonalControlPlaneUpdateInput): PersonalControlPlaneState {
  return getDefaultPersonalControlPlaneStore().updateState(input)
}
