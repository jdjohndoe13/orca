import { windowOwns } from '../person/person-workspace-target'
import { isServerPopupSessionTab } from '../../session-lifecycle/projection/server-popup-browser-tabs'
import { getMobileSessionSnapshotTabIdentityKeys } from '../../session-lifecycle/projection/mobile-session-tab-merge'
import type { RuntimeMobileSessionTabsSnapshot } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { RuntimeMobileSessionBrowserTab } from '../../../../shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'

/** A renderer-built base's accepted identity keys, matched against the snapshot's merge-stripped epoch. */
export function getAcceptedRendererIdentityKeysForMobileSessionSnapshot(args: {
  snapshot: RuntimeMobileSessionTabsSnapshot
  acceptedByWorktree: {
    get(
      worktreeId: string
    ): { publicationEpoch: string; rendererTabIdentityKeys: ReadonlySet<string> } | undefined
  }
}): ReadonlySet<string> | null {
  const { snapshot, acceptedByWorktree } = args
  const baseEpoch = snapshot.publicationEpoch.split(':headless-merge:')[0]
  const accepted = acceptedByWorktree.get(snapshot.worktree)
  return accepted?.publicationEpoch === baseEpoch ? accepted.rendererTabIdentityKeys : null
}

export function isHeadlessOwnedMobileBrowserTab(
  tab: RuntimeMobileSessionBrowserTab,
  isHeadlessBuiltBase: boolean,
  rendererTabIdentityKeys: ReadonlySet<string> | null
): boolean {
  if (isHeadlessBuiltBase) {
    return true
  }
  if (rendererTabIdentityKeys) {
    return !getMobileSessionSnapshotTabIdentityKeys(tab).some((id) =>
      rendererTabIdentityKeys.has(id)
    )
  }
  return false
}

export function isRendererOwnedMobileBrowserTab(
  snapshot: RuntimeMobileSessionTabsSnapshot,
  tab: RuntimeMobileSessionBrowserTab,
  hasAuthoritativeWindow: boolean,
  isHeadlessOwned: boolean
): boolean {
  // A closed window's webviews are gone, so its rows need live pages like any other.
  if (
    tab.placement?.kind === 'client' ||
    isServerPopupSessionTab(tab) ||
    !windowOwns(snapshot.worktree) ||
    !hasAuthoritativeWindow
  ) {
    return false
  }
  return !isHeadlessOwned
}

export function getRendererOwnedBrowserPageIds(args: {
  snapshot: RuntimeMobileSessionTabsSnapshot | undefined
  isRendererOwned: (
    snapshot: RuntimeMobileSessionTabsSnapshot,
    tab: RuntimeMobileSessionBrowserTab
  ) => boolean
}): Set<string> {
  const { snapshot, isRendererOwned } = args
  return new Set(
    snapshot?.tabs.flatMap((tab) =>
      tab.type === 'browser' && tab.browserPageId && isRendererOwned(snapshot, tab)
        ? [tab.browserPageId]
        : []
    )
  )
}
