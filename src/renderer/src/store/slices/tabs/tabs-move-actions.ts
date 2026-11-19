import type { TabsSlice, TabsSliceGet, TabsSliceSet } from './tabs-slice-contract'
import { collapseWorktreeGroupLayout } from '../../../../../shared/workspace-layout/tab-groups/tab-group-layout-tree'
import { buildActiveSurfacePatch } from './tabs-surface'
import { findGroupAndWorktree, findGroupForTab, findTabAndWorktree } from './tab-group-state'
import {
  pickNextActiveTab,
  recordRecentTabActivation,
  sanitizeRecentTabIds
} from './tab-selection-history'
import { dedupeTabOrder } from '../../../../../shared/workspace-layout/tab-groups/tab-order'
import {
  replaceRecordEntries,
  replaceTabBuckets
} from '../../record-transitions/keyed-record-transitions'
import { getWorkspaceIdFromSessionKey } from '../../../../../shared/workspace-session-worktree-key'

export function createTabsMoveActions(
  set: TabsSliceSet,
  get: TabsSliceGet
): Pick<TabsSlice, 'moveUnifiedTabToGroup'> {
  return {
    moveUnifiedTabToGroup: (tabId, targetGroupId, opts) => {
      let moved = false
      set((state) => {
        const foundTab = findTabAndWorktree(state.unifiedTabsByWorktree, tabId)
        const foundTarget = findGroupAndWorktree(state.groupsByWorktree, targetGroupId)
        if (!foundTab || !foundTarget || foundTab.worktreeId !== foundTarget.worktreeId) {
          return state
        }
        // Both lookups walked the records, so the id they hand back is the row key — `host|id` for
        // a contested workspace id (STA-4343). Comparing the two is still the right ownership test.
        const { tab } = foundTab
        const rowKey = foundTab.worktreeId
        const worktreeId = getWorkspaceIdFromSessionKey(rowKey)
        if (tab.groupId === targetGroupId) {
          return state
        }
        const sourceGroup = findGroupForTab(state.groupsByWorktree, rowKey, tab.groupId)
        const targetGroup = foundTarget.group
        if (!sourceGroup) {
          return state
        }
        moved = true

        const dedupedSourceGroupOrder = dedupeTabOrder(sourceGroup.tabOrder)
        const sourceOrder = dedupeTabOrder(dedupedSourceGroupOrder.filter((id) => id !== tabId))
        // Stale target orders may already contain tabId; dedupe to prevent duplicate React keys (also guarded in dropUnifiedTab).
        const targetOrder = dedupeTabOrder(targetGroup.tabOrder.filter((id) => id !== tabId))
        const targetIndex = Math.max(
          0,
          Math.min(opts?.index ?? targetOrder.length, targetOrder.length)
        )
        targetOrder.splice(targetIndex, 0, tabId)
        let nextActiveGroupId = opts?.activate
          ? targetGroupId
          : state.activeGroupIdByWorktree[rowKey]
        const sourceRecentTabIds = sanitizeRecentTabIds(
          (sourceGroup.recentTabIds ?? []).filter((id) => id !== tabId),
          sourceOrder
        )
        const nextGroups = (state.groupsByWorktree[rowKey] ?? []).map((group) => {
          if (group.id === sourceGroup.id) {
            return {
              ...group,
              activeTabId:
                group.activeTabId === tabId
                  ? // Why: keep MRU-aware selection so the user lands on their previously-focused tab, not a visual neighbor.
                    pickNextActiveTab(
                      dedupedSourceGroupOrder,
                      sourceGroup.recentTabIds,
                      tabId,
                      state.unifiedTabsByWorktree[rowKey]
                    )
                  : group.activeTabId,
              tabOrder: sourceOrder,
              recentTabIds: sourceRecentTabIds
            }
          }
          if (group.id === targetGroupId) {
            const sanitizedTargetRecent = sanitizeRecentTabIds(group.recentTabIds, targetOrder)
            return {
              ...group,
              activeTabId: opts?.activate ? tabId : group.activeTabId,
              tabOrder: targetOrder,
              recentTabIds: opts?.activate
                ? recordRecentTabActivation(
                    group.recentTabIds,
                    targetOrder,
                    group.activeTabId,
                    tabId
                  )
                : sanitizedTargetRecent
            }
          }
          return group
        })
        let nextLayoutByWorktree = state.layoutByWorktree
        let filteredGroups = nextGroups
        const currentLayout = state.layoutByWorktree[rowKey]
        if (sourceOrder.length === 0) {
          filteredGroups = nextGroups.filter((group) => group.id !== sourceGroup.id)
          if (currentLayout) {
            const collapsed = collapseWorktreeGroupLayout(
              currentLayout,
              nextActiveGroupId,
              sourceGroup.id,
              targetGroupId
            )
            nextLayoutByWorktree = replaceRecordEntries(state.layoutByWorktree, [
              [rowKey, collapsed.layout]
            ])
            nextActiveGroupId = collapsed.activeGroupId
          }
        }
        const nextActiveGroupIdByWorktreeResolved = replaceRecordEntries(
          state.activeGroupIdByWorktree,
          [[rowKey, nextActiveGroupId]]
        )
        const nextGroupsByWorktree = replaceRecordEntries(state.groupsByWorktree, [
          [rowKey, filteredGroups]
        ])
        const nextUnifiedTabsByWorktree = replaceTabBuckets(state.unifiedTabsByWorktree, [
          [
            rowKey,
            (state.unifiedTabsByWorktree[rowKey] ?? []).map((candidate) =>
              candidate.id === tabId ? { ...candidate, groupId: targetGroupId } : candidate
            )
          ]
        ])
        return {
          unifiedTabsByWorktree: nextUnifiedTabsByWorktree,
          groupsByWorktree: nextGroupsByWorktree,
          layoutByWorktree: nextLayoutByWorktree,
          activeGroupIdByWorktree: nextActiveGroupIdByWorktreeResolved,
          // The global selection holds the bare id; the row key is the record's spelling.
          ...(state.activeWorktreeId === worktreeId
            ? buildActiveSurfacePatch(
                {
                  ...state,
                  unifiedTabsByWorktree: nextUnifiedTabsByWorktree,
                  groupsByWorktree: nextGroupsByWorktree,
                  layoutByWorktree: nextLayoutByWorktree,
                  activeGroupIdByWorktree: nextActiveGroupIdByWorktreeResolved
                },
                worktreeId,
                nextActiveGroupIdByWorktreeResolved[rowKey] ?? null,
                rowKey
              )
            : {})
        }
      })
      if (moved && opts?.recordInteraction !== false) {
        get().recordFeatureInteraction?.('tab-splits')
      }
      return moved
    }
  }
}
