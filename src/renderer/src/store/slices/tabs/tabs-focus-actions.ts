import type { TabsSlice, TabsSliceGet, TabsSliceSet } from './tabs-slice-contract'
import { findTabAndWorktree, findTabByEntityInGroup } from './tab-group-state'
import { recordRecentTabActivation } from './tab-selection-history'
import { selectActiveTabForWorktree } from './active-tab-selection'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import type { AppState } from '../../types'
import {
  clearCreatedTabSelectionsForWorktree,
  expectCreatedTabSelection,
  hasPendingCreatedTabSelection,
  pendingCreatedTab
} from '@/runtime/workspace-layout/intents/layout-owner-pane-intents'
import { focusedTabSelectionKey } from './focused-tab-selection-key'
import { withPreviewEnded } from './tab-preview-flag'
import { endsPreviewHere, promotePreviewTabsThroughLayoutOwner } from './preview-tab-promotion'
import {
  replaceRecordEntries,
  replaceTabBuckets
} from '../../record-transitions/keyed-record-transitions'
import { getWorkspaceIdFromSessionKey } from '../../../../../shared/workspace-session-worktree-key'
import { resolveWorkspaceSessionRowKey } from '../../workspace-session-key'

/** Activation ends a preview unless it preserves it; main's frame ends one main owns. */
function withPreviewOnActivation(tab: Tab, preservePreview: boolean, endsHere: boolean): Tab {
  return preservePreview || !endsHere ? tab : withPreviewEnded(tab)
}

type ActivationState = Pick<
  AppState,
  'unifiedTabsByWorktree' | 'groupsByWorktree' | 'activeGroupIdByWorktree'
>

function sameStringArray(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) {
    return false
  }
  for (let i = 0; i < b.length; i += 1) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

/** The store update that makes `tab` its group's active tab and its group the active one;
 *  `endsPreview` is `endsPreviewHere` for the tab's workspace. */
export function tabActivationPatch(
  state: ActivationState,
  tab: Tab,
  worktreeId: string,
  opts: { preservePreview?: boolean; recordFocus?: boolean } | undefined,
  endsPreview: boolean,
  // Where this workspace's rows live: `host|id` for a contested id (STA-4343).
  rowKey: string = worktreeId
): Partial<ActivationState> {
  const tabId = tab.id
  const nextTab = withPreviewOnActivation(tab, opts?.preservePreview === true, endsPreview)
  const recordFocus = opts?.recordFocus !== false
  const updatesTabEntry = recordFocus || nextTab !== tab
  const existingGroups = state.groupsByWorktree[rowKey] ?? []
  let groupsChanged = !Object.hasOwn(state.groupsByWorktree, rowKey)
  const nextGroups = existingGroups.map((group) => {
    if (group.id !== tab.groupId) {
      return group
    }
    const nextRecentTabIds = recordRecentTabActivation(
      group.recentTabIds,
      group.tabOrder,
      group.activeTabId,
      tabId
    )
    if (group.activeTabId === tabId && sameStringArray(group.recentTabIds, nextRecentTabIds)) {
      return group
    }
    groupsChanged = true
    return {
      ...group,
      activeTabId: tabId,
      // Track MRU for close-time selection, pruning removed IDs.
      recentTabIds: nextRecentTabIds
    }
  })
  return {
    ...(updatesTabEntry
      ? {
          unifiedTabsByWorktree: replaceTabBuckets(state.unifiedTabsByWorktree, [
            [
              rowKey,
              (state.unifiedTabsByWorktree[rowKey] ?? []).map((item) =>
                item.id === tabId
                  ? {
                      ...withPreviewOnActivation(item, opts?.preservePreview === true, endsPreview),
                      ...(recordFocus ? { lastFocusedAt: Date.now() } : {})
                    }
                  : item
              )
            ]
          ])
        }
      : {}),
    // Preserve group map references when this tab is already active in its group to avoid cascading re-renders.
    groupsByWorktree: groupsChanged
      ? replaceRecordEntries(state.groupsByWorktree, [[rowKey, nextGroups]])
      : state.groupsByWorktree,
    activeGroupIdByWorktree:
      state.activeGroupIdByWorktree[rowKey] === tab.groupId
        ? state.activeGroupIdByWorktree
        : replaceRecordEntries(state.activeGroupIdByWorktree, [[rowKey, tab.groupId]])
  }
}

export function createTabsFocusActions(
  _set: TabsSliceSet,
  get: TabsSliceGet
): Pick<TabsSlice, 'getTab' | 'getActiveTab' | 'findTabForEntityInGroup' | 'activateTab'> {
  const set = _set
  return {
    getTab: (tabId) => findTabAndWorktree(get().unifiedTabsByWorktree, tabId)?.tab ?? null,

    getActiveTab: (worktreeId) => {
      const state = get()
      // The rows live under the session key, `host|id` for a contested workspace id (STA-4343).
      return selectActiveTabForWorktree(
        state,
        worktreeId,
        resolveWorkspaceSessionRowKey(state, worktreeId)
      )
    },

    findTabForEntityInGroup: (worktreeId, groupId, entityId, contentType) =>
      findTabByEntityInGroup(
        get().unifiedTabsByWorktree,
        resolveWorkspaceSessionRowKey(get(), worktreeId),
        groupId,
        entityId,
        contentType
      ),

    activateTab: (tabId, opts) => {
      const promoted: Tab[] = []
      const outcome: {
        activated: { worktreeId: string; tabId: string } | null
        pendingActivate: { worktreeId: string; tabId: string; selection: string } | null
      } = { activated: null, pendingActivate: null }
      set((state) => {
        const scopedWorktreeId = opts?.worktreeId
        let found: ReturnType<typeof findTabAndWorktree>
        if (scopedWorktreeId !== undefined) {
          // A caller names the workspace by its bare id; the record may key it `host|id`.
          const scopedKey = resolveWorkspaceSessionRowKey(state, scopedWorktreeId)
          const scopedTabs = Object.hasOwn(state.unifiedTabsByWorktree, scopedKey)
            ? state.unifiedTabsByWorktree[scopedKey]
            : []
          const scopedTab = scopedTabs.find((tab) => tab.id === tabId)
          found = scopedTab ? { tab: scopedTab, worktreeId: scopedKey } : null
        } else {
          found = findTabAndWorktree(state.unifiedTabsByWorktree, tabId)
        }
        if (!found) {
          const pending = pendingCreatedTab(tabId)
          if (
            pending &&
            (scopedWorktreeId === undefined || pending.worktreeId === scopedWorktreeId) &&
            !hasPendingCreatedTabSelection(pending.tabId)
          ) {
            outcome.pendingActivate = {
              worktreeId: pending.worktreeId,
              tabId: pending.tabId,
              selection: focusedTabSelectionKey(state, pending.worktreeId)
            }
          }

          return state
        }
        const { tab } = found
        // Both lookups walked the records, so the id they hand back is the row key — `host|id`
        // for a contested workspace id (STA-4343). The intents registry and the unread-bell
        // guard below both speak the bare id.
        const rowKey = found.worktreeId
        const worktreeId = getWorkspaceIdFromSessionKey(rowKey)
        outcome.activated = { worktreeId, tabId: tab.id }
        if (tab.isPreview && !opts?.preservePreview) {
          promoted.push(tab)
        }
        // Why: activating a terminal tab dismisses its tab-level bell — the user has moved their eyes here.
        // Why (activeWorktree guard below): only when the tab is in the active worktree, else the unseen signal is lost (mirrors focusGroup).
        const terminalEntityId = tab.contentType === 'terminal' ? tab.entityId : null
        const nextUnreadTerminalTabs =
          state.activeWorktreeId === worktreeId &&
          terminalEntityId &&
          state.unreadTerminalTabs[terminalEntityId]
            ? (() => {
                const copy = { ...state.unreadTerminalTabs }
                delete copy[terminalEntityId]
                return copy
              })()
            : state.unreadTerminalTabs
        return {
          ...tabActivationPatch(
            state,
            tab,
            worktreeId,
            opts,
            endsPreviewHere(state, worktreeId),
            rowKey
          ),
          // Why: skip writing unreadTerminalTabs when the reference is unchanged, avoiding a no-op alloc that re-runs full-state selectors.
          ...(nextUnreadTerminalTabs !== state.unreadTerminalTabs
            ? { unreadTerminalTabs: nextUnreadTerminalTabs }
            : {})
        }
      })

      if (outcome.activated) {
        clearCreatedTabSelectionsForWorktree(outcome.activated.worktreeId, outcome.activated.tabId)
      } else if (outcome.pendingActivate) {
        expectCreatedTabSelection(outcome.pendingActivate)
      }

      // Main makes the activated preview permanent; its frame clears the flag.
      if (promoted.length > 0) {
        promotePreviewTabsThroughLayoutOwner(get(), set, promoted)
      }
    }
  }
}
