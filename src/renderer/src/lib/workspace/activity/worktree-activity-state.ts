import type { AppState } from '@/store/types'
import { getTabIdToWorktreeId } from '../tabs/tab-worktree-index'
import { createAgentStatusEpochSelector } from '../../agent-status/evidence/agent-status-epoch-selector'
import { tabHasLivePty } from '../../../../../shared/workspace-layout/terminal-surfaces/tab-has-live-pty'
import type { TerminalTab } from '../../../../../shared/workspace-layout/terminal-tab-types'
import { isFreshNonDoneAgentStatus } from '../../../../../shared/agent-status/contracts/agent-status-freshness'
import type { AgentStatusEntry } from '../../../../../shared/agent-status/contracts/agent-status-types'
import { resolveAgentStatusWorktreeId } from '../../../../../shared/agent-status/identity/agent-status-worktree-attribution'
import {
  liveAgentStatusOf,
  strongerLiveAgentStatus,
  type LiveAgentWorktreeStatus
} from '../../../../../shared/sidebar-list/feed-facts/workspace-activity-facts'
import { isWebTerminalSurfaceTabId } from '../../../../../shared/workspace-layout/terminal-surface-id'
import { parsePaneKey } from '../../../../../shared/workspace-layout/stable-pane-id'
import type { ContestedWorkspaceIds } from '../../../../../shared/workspace-session-worktree-key'
import { agentRowBucketKey } from '../../../../../shared/worktree/agent-row-bucket-key'

type TerminalLikeTab = Pick<TerminalTab, 'id'>
type BrowserLikeTab = { id: string }

type TabsByWorktree = Record<string, readonly TerminalLikeTab[]>
type PtyIdsByTabId = Record<string, string[]>
type BrowserTabsByWorktree = Record<string, readonly BrowserLikeTab[]>

const EMPTY_WORKTREE_IDS: ReadonlySet<string> = new Set()

export function sameWorktreeIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) {
    return true
  }
  if (a.size !== b.size) {
    return false
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false
    }
  }
  return true
}

/**
 * Session row keys (STA-4343) that currently have a live agent session,
 * derived from the live `agentStatusByPaneKey` map. A contested id's rows
 * bucket under `host|id` — the same spelling the card reads its tabs by — so
 * one host's agent never keeps another claimant's card awake. An uncontested
 * id keeps the bare key.
 *
 * Why only fresh in-progress rows: disconnected SSH and completed headless
 * agents can retain status entries without an open session.
 */
export function getWorktreeIdsWithLiveAgent(
  agentStatusByPaneKey: ReadonlyMap<string, AgentStatusEntry> | null | undefined,
  tabsByWorktree: TabsByWorktree | null | undefined,
  now: number,
  contested?: ContestedWorkspaceIds
): Set<string> {
  return new Set(
    getLiveAgentStatusByWorktreeId(agentStatusByPaneKey, tabsByWorktree, now, contested).keys()
  )
}

/** Live-agent worktree row keys for a store subscription; recomputes on an agent-status epoch or input change, reusing the prior Set when membership is unchanged. */
export const createLiveAgentWorktreeIdsSelector = () => {
  let previous: Set<string> | null = null
  return createAgentStatusEpochSelector(
    (
      state: Pick<AppState, 'agentStatusEpoch' | 'agentStatusByPaneKey'>,
      tabsByWorktree: TabsByWorktree | null | undefined,
      now: number,
      contested?: ContestedWorkspaceIds
    ) => {
      const next = getWorktreeIdsWithLiveAgent(
        state.agentStatusByPaneKey,
        tabsByWorktree,
        now,
        contested
      )
      if (previous && sameWorktreeIdSet(previous, next)) {
        return previous
      }
      previous = next
      return next
    }
  )
}

export function getLiveAgentStatusByWorktreeId(
  agentStatusByPaneKey: ReadonlyMap<string, AgentStatusEntry> | null | undefined,
  tabsByWorktree: TabsByWorktree | null | undefined,
  now: number,
  contested?: ContestedWorkspaceIds
): Map<string, LiveAgentWorktreeStatus> {
  const result = new Map<string, LiveAgentWorktreeStatus>()
  if (!agentStatusByPaneKey || agentStatusByPaneKey.size === 0) {
    return result
  }
  let worktreeIdByTabId: ReadonlyMap<string, string> | null = null
  for (const entry of agentStatusByPaneKey.values()) {
    if (!isFreshNonDoneAgentStatus(entry, now)) {
      continue
    }
    worktreeIdByTabId ??= getTabIdToWorktreeId(tabsByWorktree)
    const resolvedWorktreeId = resolveAgentStatusWorktreeId(entry, worktreeIdByTabId)
    if (!resolvedWorktreeId) {
      continue
    }
    // Why the row key (STA-4343): a paired host reports its OWN bare id, so the
    // resolved id alone merges both claimants' rows into one bucket — the bug
    // behind one host's agent keeping every claimant's card awake. The entry's
    // transport stamp names the host, exactly as the sidebar's inline rows
    // bucket them (`agentRowBucketKey`); an uncontested id keeps the bare key.
    const tabId = entry.paneKey ? parsePaneTabId(entry.paneKey) : undefined
    const remote = Boolean(entry.connectionId) || isWebTerminalSurfaceTabId(tabId ?? '')
    const worktreeId =
      agentRowBucketKey({
        worktreeId: resolvedWorktreeId,
        // A mirrored tab id can collide, so the tab index is not evidence here.
        tabRowKey: remote ? undefined : tabId ? worktreeIdByTabId.get(tabId) : undefined,
        tabId: tabId ?? '',
        entry,
        contested
      }) ?? resolvedWorktreeId
    result.set(
      worktreeId,
      strongerLiveAgentStatus(result.get(worktreeId), liveAgentStatusOf(entry))
    )
  }
  return result
}

function parsePaneTabId(paneKey: string): string | undefined {
  const parsed = parsePaneKey(paneKey)
  return parsed?.tabId
}

/**
 * Whether the workspace's activity is awake. `rowKey` is the workspace's
 * SESSION ROW KEY (STA-4343): a contested id's rows live under `host|id`, so
 * every read here must use the same spelling or the card reads no tabs at all
 * and a live console reads as asleep.
 */
export function hasActiveWorkspaceActivity(
  rowKey: string,
  tabsByWorktree: TabsByWorktree | null | undefined,
  ptyIdsByTabId: PtyIdsByTabId | null | undefined,
  browserTabsByWorktree: BrowserTabsByWorktree | null | undefined,
  worktreeIdsWithLiveAgent: ReadonlySet<string>,
  worktreeIdsWithStructuredChat: ReadonlySet<string> = EMPTY_WORKTREE_IDS,
  worktreeIdsWithLivePty?: ReadonlySet<string>
): boolean {
  const tabs = tabsByWorktree?.[rowKey] ?? []
  const hasLiveTerminal =
    worktreeIdsWithLivePty !== undefined
      ? worktreeIdsWithLivePty.has(rowKey)
      : ptyIdsByTabId != null && tabs.some((tab) => tabHasLivePty(ptyIdsByTabId, tab.id))
  const hasBrowser = (browserTabsByWorktree?.[rowKey] ?? []).length > 0
  // Why: a running agent keeps the workspace visible through brief PTY gaps
  // such as an SSH reconnect or an unmounted remote pane. #7197
  const hasLiveAgent = worktreeIdsWithLiveAgent.has(rowKey)
  // Why not folded into hasLiveTerminal: a structured chat has no PTY and no entry in
  // tabsByWorktree, so every terminal-shaped signal above reads it as absent.
  const hasStructuredChat = worktreeIdsWithStructuredChat.has(rowKey)
  return hasLiveTerminal || hasBrowser || hasLiveAgent || hasStructuredChat
}

export function isInactiveWorkspace(
  rowKey: string,
  tabsByWorktree: TabsByWorktree | null | undefined,
  ptyIdsByTabId: PtyIdsByTabId | null | undefined,
  browserTabsByWorktree: BrowserTabsByWorktree | null | undefined,
  worktreeIdsWithLiveAgent: ReadonlySet<string>,
  worktreeIdsWithStructuredChat: ReadonlySet<string> = EMPTY_WORKTREE_IDS,
  worktreeIdsWithLivePty?: ReadonlySet<string>
): boolean {
  return !hasActiveWorkspaceActivity(
    rowKey,
    tabsByWorktree,
    ptyIdsByTabId,
    browserTabsByWorktree,
    worktreeIdsWithLiveAgent,
    worktreeIdsWithStructuredChat,
    worktreeIdsWithLivePty
  )
}
