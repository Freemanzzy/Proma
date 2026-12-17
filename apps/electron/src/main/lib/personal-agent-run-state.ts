import type { AgentProviderAdapter } from '@proma/shared'
import { isStaleActiveQueueError } from './agent-queue-routing'

/** Adapter entries include initialization, tools and shutdown/drain, not just model streaming. */
export function personalActiveSessionIds(
  owned: ReadonlyMap<string, unknown>,
  adapter: AgentProviderAdapter,
): string[] {
  return [...new Set([...owned.keys(), ...(adapter.getActiveSessionIds?.() ?? [])])]
}

/** A queue rejection only proves non-acceptance, never that the original query has stopped. */
export function personalCanReleaseStaleRun(
  error: unknown,
  adapter: AgentProviderAdapter,
  sessionId: string,
  queuedGeneration: number | undefined,
  currentGeneration: number | undefined,
): boolean {
  if (!isStaleActiveQueueError(error) || queuedGeneration === undefined || queuedGeneration !== currentGeneration) return false
  // An adapter without a lifecycle witness is unknown: keep the slot so Stop can still find the run.
  return adapter.getActiveSessionIds !== undefined && !adapter.getActiveSessionIds().includes(sessionId)
}

/** Manual next() loops do not get for-await's automatic IteratorClose on early exits. */
export async function personalCloseAgentIterator(
  iterator: AsyncIterator<unknown> | undefined,
): Promise<void> {
  await iterator?.return?.()
}
