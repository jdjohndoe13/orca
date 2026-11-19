import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import { hasAwakeStructuredChat } from '@/store/slices/agent-status/structured-sessions/structured-chat-slept-at'
import { resolveWorktreeStatusParts } from '@/lib/workspace/activity/worktree-status'
import { EMPTY_BROWSER_TABS, EMPTY_TABS } from './worktree-card-empty-inputs'
import {
  selectLivePtyIdsForWorktree,
  selectPaneForegroundAgentsForWorktree,
  selectTerminalLayoutRootsForWorktree,
  selectRuntimePaneTitlesForWorktree
} from './worktree-card-status-inputs'
import { selectWorktreeAgentActivitySummary } from './worktree-agent-activity-summary'
import { resolveWorkspaceSessionKey } from '@/store/workspace-session-key'
import { selectStoppedWslDistro } from '@/runtime/hosts/wsl/wsl-host-stopped-status'
import { selectWorkspaceRuntimeEnvironmentId } from '../../../../lib/workspace/ownership/workspace-runtime-environment'
import { parseRemoteRuntimePtyId } from '../../../../../../shared/remote-runtime/remote-runtime-pty-id'
import { composeWorktreeHostIdentity } from '../../../../../../shared/worktree/host-qualified-identity'
import {
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { getPtyExecutionHost } from '../../../../../../shared/terminal/pty/lifecycle/terminal-execution-host'
import {
  isExecutionHostForWorktree,
  resolveQualifiedWorktreeExecutionOwner
} from '@/lib/workspace/ownership/qualified-worktree-execution-owner'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import { getSharedWorktreeAgentRowsSelector } from './worktree-agent-rows-projection'
import {
  applyAgentPaneActivityFlags,
  createAgentPaneActivityFlags,
  type AgentPaneActivityFlags,
  type WorktreeStatus
} from '../../../../../../shared/worktree/row-display/worktree-status-rollup'
import { isAgentStatusFresh } from '../../../../../../shared/agent-status/contracts/agent-status-freshness'

/** The Start card's rule: a pane with no server yet, or on the stopped one, ended with its distro. */
function withoutStoppedHostPtys(
  ptyIdsByTabId: Record<string, string[]>,
  stoppedEnvironmentId: string
): Record<string, string[]> {
  const live: Record<string, string[]> = {}
  for (const [tabId, ptyIds] of Object.entries(ptyIdsByTabId)) {
    const kept = ptyIds.filter((ptyId) => {
      const environmentId = parseRemoteRuntimePtyId(ptyId)?.environmentId
      return environmentId != null && environmentId !== stoppedEnvironmentId
    })
    if (kept.length > 0) {
      live[tabId] = kept.length === ptyIds.length ? ptyIds : kept
    }
  }
  return live
}

// Why the cheap check first: every card's selector runs on each store update, and few hosts stop.
function hasStoppedWslHost(state: {
  wslHostStatuses?: Record<string, { state: string }>
}): boolean {
  for (const id in state.wslHostStatuses) {
    if (state.wslHostStatuses[id]?.state === 'distro-stopped') {
      return true
    }
  }
  return false
}

function selectStoppedWorktreeEnvironmentId(state: AppState, worktreeId: string): string | null {
  if (!hasStoppedWslHost(state)) {
    return null
  }
  const owner = selectWorkspaceRuntimeEnvironmentId(state, worktreeId)
  return owner && selectStoppedWslDistro(state, owner) !== null ? owner : null
}

type StatusMemo = {
  inputs: readonly unknown[]
  status: WorktreeStatus
  /** The terminal-title status before explicit agent rows rank over it. */
  titleStatus: WorktreeStatus
}

// Carry only the workspaces read in the previous snapshot, regardless of how many were visible.
let generation: {
  state: AppState
  byWorktreeId: Map<string, StatusMemo>
  carried: ReadonlyMap<string, StatusMemo> | undefined
} | null = null

export function selectWorktreeActivityStatus(
  statusInputs: AppState,
  worktreeId: string,
  hostId?: ExecutionHostId | null
): WorktreeStatus {
  if (generation?.state !== statusInputs) {
    generation = {
      state: statusInputs,
      byWorktreeId: new Map(),
      carried: generation?.byWorktreeId
    }
  }
  // Why the row key (STA-4343): a contested id's rows live under `host|id`, so
  // reading by the bare id would show the co-claimant's tabs and agent rows.
  // An uncontested id keeps the bare key byte-identically.
  const rowKey = resolveWorkspaceSessionKey(statusInputs, worktreeId, hostId)
  const { byWorktreeId, carried } = generation
  // The memo key keeps upstream's host-scoped view (the hostId filter changes the result) and
  // carries the row key, so a contested id's per-host rows never share a memo with the bare bucket.
  const key = hostId ? composeWorktreeHostIdentity(hostId, rowKey) : rowKey
  let memo = byWorktreeId.get(key)
  if (memo === undefined) {
    memo = resolveMemoizedStatus(statusInputs, worktreeId, rowKey, carried?.get(key), hostId)
    byWorktreeId.set(key, memo)
  }
  return memo.status
}

/** What a workspace's terminal titles say before explicit agent rows rank over them: a failed hook on one
 *  pane outranks another tab's working title for the dot, but the work is still there. Same memo. */
export function selectWorktreeTitleActivityStatus(
  statusInputs: AppState,
  worktreeId: string
): WorktreeStatus {
  selectWorktreeActivityStatus(statusInputs, worktreeId)
  return generation!.byWorktreeId.get(resolveWorkspaceSessionKey(statusInputs, worktreeId))!
    .titleStatus
}

function resolveMemoizedStatus(
  statusInputs: AppState,
  worktreeId: string,
  rowKey: string,
  memo: StatusMemo | undefined,
  hostId?: ExecutionHostId | null
): StatusMemo {
  // The projection and the tab-keyed records are keyed by the session row key (STA-4343); the
  // ownership queries below stay on the bare id the catalog names.
  const summary = selectWorktreeAgentActivitySummary(statusInputs, rowKey)
  const agents = hostId
    ? getSharedWorktreeAgentRowsSelector(rowKey, hostId)(statusInputs)
    : undefined
  const stoppedOwner = selectStoppedWorktreeEnvironmentId(statusInputs, worktreeId)
  const stoppedEnvironment =
    hostId &&
    stoppedOwner &&
    !isExecutionHostForWorktree(
      statusInputs,
      worktreeId,
      hostId,
      toRuntimeExecutionHostId(stoppedOwner)
    )
      ? null
      : stoppedOwner
  const inputs = [
    statusInputs.tabsByWorktree[rowKey] ?? EMPTY_TABS,
    statusInputs.browserTabsByWorktree[rowKey] ?? EMPTY_BROWSER_TABS,
    hasAwakeStructuredChat(
      statusInputs.unifiedTabsByWorktree[rowKey],
      statusInputs.structuredChatSleptAtByPaneKey
    ),
    selectLivePtyIdsForWorktree(statusInputs, rowKey),
    stoppedEnvironment,
    selectRuntimePaneTitlesForWorktree(statusInputs, rowKey),
    selectTerminalLayoutRootsForWorktree(statusInputs, rowKey),
    selectPaneForegroundAgentsForWorktree(statusInputs, rowKey),
    summary,
    agents,
    hostId ? statusInputs.unifiedTabsByWorktree[rowKey] : undefined,
    hostId ? statusInputs.structuredChatSleptAtByPaneKey : undefined,
    hostId ? selectWorktreesByRepo(statusInputs) : undefined,
    hostId ? statusInputs.repos : undefined
  ] as const
  if (memo && inputs.every((input, index) => input === memo.inputs[index])) {
    return memo
  }
  const [
    allTabs,
    allBrowserTabs,
    anyStructuredChat,
    ptyIdsByTabId,
    stoppedEnvironmentId,
    runtimePaneTitlesByTabId,
    terminalLayoutRootsByTabId,
    paneForegroundAgentByPaneKey
  ] = inputs
  let tabs = allTabs
  let browserTabs = allBrowserTabs
  let hasStructuredChat = anyStructuredChat
  let flags: AgentPaneActivityFlags = summary
  if (hostId) {
    const unifiedTabs = statusInputs.unifiedTabsByWorktree[rowKey] ?? []
    const hostByEntityId = new Map(unifiedTabs.map((tab) => [tab.entityId, tab.executionHostId]))
    const defaultHost = resolveQualifiedWorktreeExecutionOwner(
      selectWorktreesByRepo(statusInputs),
      statusInputs.repos,
      worktreeId
    )?.hostId
    const belongs = (sourceHost: ExecutionHostId | 'foreign' | null | undefined): boolean =>
      isExecutionHostForWorktree(
        statusInputs,
        worktreeId,
        hostId,
        sourceHost ?? defaultHost ?? null
      )
    tabs = allTabs.filter((tab) => {
      const ptyId = ptyIdsByTabId[tab.id]?.[0] ?? tab.ptyId
      return belongs(
        hostByEntityId.get(tab.id) ??
          getPtyExecutionHost(ptyId) ??
          defaultHost ??
          (ptyId ? 'local' : null)
      )
    })
    browserTabs = allBrowserTabs.filter((tab) => belongs(hostByEntityId.get(tab.id)))
    hasStructuredChat = hasAwakeStructuredChat(
      unifiedTabs.filter((tab) => belongs(tab.executionHostId)),
      statusInputs.structuredChatSleptAtByPaneKey
    )
    const ownedFlags = createAgentPaneActivityFlags()
    const now = Date.now()
    for (const { entry, state } of agents ?? []) {
      if (state === entry.state && !entry.restoredUnconfirmed && isAgentStatusFresh(entry, now)) {
        applyAgentPaneActivityFlags(ownedFlags, entry)
      }
    }
    flags = ownedFlags
  }
  const { status, heuristic } = resolveWorktreeStatusParts({
    tabs,
    browserTabs,
    hasStructuredChat,
    ptyIdsByTabId: stoppedEnvironmentId
      ? withoutStoppedHostPtys(ptyIdsByTabId, stoppedEnvironmentId)
      : ptyIdsByTabId,
    runtimePaneTitlesByTabId,
    agentStatusPaneIdsByTabId: summary.agentStatusPaneIdsByTabId,
    stalePaneIdsByTabId: summary.stalePaneIdsByTabId,
    terminalLayoutRootsByTabId,
    paneForegroundAgentByPaneKey,
    hasPermission: flags.hasPermission,
    hasLiveWorking: flags.hasLiveWorking,
    hasLiveMonitoring: flags.hasLiveMonitoring,
    hasFailed: flags.hasFailed,
    hasInterrupted: flags.hasInterrupted,
    hasUnconfirmed: flags.hasUnconfirmed,
    hasLiveDone: flags.hasLiveDone
  })
  return { inputs, status, titleStatus: heuristic }
}

/**
 * The row key subscription (STA-4343): the contested set flips while the app
 * runs (a second host registers the path, or one drops out), so every read
 * below must move to the new key on the same publication — the same rule the
 * sidebar's inline agent rows follow (`useWorktreeAgentRows`).
 */
export function useWorktreeSessionRowKey(
  worktreeId: string,
  executionHostId?: ExecutionHostId | null
): string {
  return useAppStore((s) => resolveWorkspaceSessionKey(s, worktreeId, executionHostId))
}

export function useWorktreeActivityStatus(
  worktreeId: string,
  executionHostId?: ExecutionHostId | null
): WorktreeStatus {
  return useAppStore((state) => selectWorktreeActivityStatus(state, worktreeId, executionHostId))
}
