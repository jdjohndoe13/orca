import { getMobileSessionSnapshotTabIdentityKeys } from '../../session-lifecycle/projection/mobile-session-tab-merge'
import { terminalLayoutContainsLeaf } from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import type { RuntimeMobileSessionTabsSnapshot } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { RuntimeMobileSessionTerminalTab } from '../../../../shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'

export function getMobileTerminalLeafPtyIds(tab: RuntimeMobileSessionTerminalTab): string[] {
  return [tab.ptyId, tab.parentLayout?.ptyIdsByLeafId?.[tab.leafId]].filter(
    (id): id is string => typeof id === 'string'
  )
}

// Why: omitted from the renderer's publication AND from persistence = durably closed; a create in flight is not.
export function listRendererRetiredTerminalTabs(args: {
  incoming: RuntimeMobileSessionTabsSnapshot
  existing: RuntimeMobileSessionTabsSnapshot
  session: WorkspaceSessionState | null | undefined
  hasPendingCreate: (parentTabId: string) => boolean
}): { tab: RuntimeMobileSessionTerminalTab; scope: 'tab' | 'leaf' }[] {
  const { incoming, existing, session, hasPendingCreate } = args
  const persistedTabs = session?.tabsByWorktree?.[existing.worktree]
  if (!session || !persistedTabs) {
    return []
  }
  const persistedTabsById = new Map(persistedTabs.map((tab) => [tab.id, tab]))
  const incomingIds = new Set(
    incoming.tabs.flatMap((tab) => getMobileSessionSnapshotTabIdentityKeys(tab))
  )
  const retired: { tab: RuntimeMobileSessionTerminalTab; scope: 'tab' | 'leaf' }[] = []
  for (const tab of existing.tabs) {
    if (
      tab.type !== 'terminal' ||
      hasPendingCreate(tab.parentTabId) ||
      getMobileSessionSnapshotTabIdentityKeys(tab).some((id) => incomingIds.has(id))
    ) {
      continue
    }
    const persistedParent = persistedTabsById.get(tab.parentTabId)
    if (!persistedParent) {
      retired.push({ tab, scope: 'tab' })
      continue
    }
    const layout = session.terminalLayoutsByTabId?.[tab.parentTabId]
    const persistedIds = new Set(
      [persistedParent.ptyId, ...Object.values(layout?.ptyIdsByLeafId ?? {})].filter(
        (id): id is string => typeof id === 'string'
      )
    )
    if (
      layout &&
      !layout.ptyIdsByLeafId?.[tab.leafId] &&
      !terminalLayoutContainsLeaf(layout.root, tab.leafId) &&
      !getMobileTerminalLeafPtyIds(tab).some((id) => persistedIds.has(id))
    ) {
      retired.push({ tab, scope: 'leaf' })
    }
  }
  return retired
}
