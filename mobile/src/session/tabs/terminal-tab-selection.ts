import { keepsTerminalPaneVisible } from '../../terminal/session/pane-layout/mobile-terminal-pane-layout'
import { pinsLaunchedTerminal, resolveLaunchedSelection } from './pending-session-selection'
import { releaseTerminalCreateLock } from '../../terminal/session/creation/terminal-create-lock'
import { setPendingOpenTarget } from '../../terminal/session/streaming/mobile-terminal-stream-subscribe'
import { activateMobileSessionTab } from './mobile-session-tab-activation'
import type { MobileSessionTab, SessionTabsResult } from './mobile-session-tabs'
import type { MobileSessionTerminalListModel } from '../../terminal/session/inventory/use-mobile-session-terminal-list'
import '../../i18n/mobile-i18n'

export function getActiveTabIdForHandle(
  tabs: readonly { id: string; type: string; terminal?: string | null }[],
  terminalHandle: string | null
): string | null {
  if (!terminalHandle) {
    return null
  }
  return (
    tabs.find((tab) => tab.type === 'terminal' && tab.terminal === terminalHandle)?.id ??
    terminalHandle
  )
}

/** Point the active handle at the applied tab's terminal, releasing the previous handle when
 *  its pane no longer shows it. The handle being activated is exempt from the release, and an
 *  active tab without a string handle (file/browser) clears the handle the same way — the
 *  transient-empty-snapshot case relies on it: only an explicit successful close clears it. */
export function applyActiveTerminalHandle(
  active: MobileSessionTab | null,
  deps: {
    activeHandleRef: { current: string | null }
    visibleHandles: readonly string[] | undefined
    setActiveHandle: (handle: string | null) => void
    subscribeToTerminal: (handle: string) => void
    unsubscribeTerminal: (handle: string) => void
  }
): void {
  const {
    activeHandleRef,
    visibleHandles,
    setActiveHandle,
    subscribeToTerminal,
    unsubscribeTerminal
  } = deps
  if (!active) {
    return
  }
  const terminal =
    active.type === 'terminal' && typeof active.terminal === 'string' ? active.terminal : undefined
  const previous = activeHandleRef.current
  if (previous && previous !== terminal && !keepsTerminalPaneVisible(previous, visibleHandles)) {
    unsubscribeTerminal(previous)
  }
  if (terminal) {
    activeHandleRef.current = terminal
    setActiveHandle(terminal)
    subscribeToTerminal(terminal)
    return
  }
  activeHandleRef.current = null
  setActiveHandle(null)
}

/** When a phone-side launch lands in the applied tabs: free its create lock, pin the terminal
 *  view if the launch demanded one, arm the open target, and persist the pick on the host so
 *  this device does not stay on its old host tab. */
export function applyLandedLaunchSelection(
  scope: MobileSessionTerminalListModel,
  result: SessionTabsResult,
  nextTabs: MobileSessionTab[]
): void {
  const pending = scope.pendingSelectionRef.current
  const launch = resolveLaunchedSelection(pending, nextTabs)
  scope.pendingSelectionRef.current = launch.selection
  if (launch.landed && pending?.kind === 'launched') {
    // Release creation when its tab lands; prompt delivery can delay the reply by a minute.
    releaseTerminalCreateLock(scope, pending.lock)
    // Pin before arming the open target: choosing the terminal view clears it as an explicit open.
    if (pinsLaunchedTerminal(pending, launch.landed, scope.nativeChatController)) {
      scope.nativeChatController.setTabView(launch.landed.id, 'terminal')
    }
    setPendingOpenTarget(scope, launch.landed.id)
  }
  if (launch.landed && scope.clientRef.current) {
    // Launches carry no navigation; persist the pick or this device stays on its old host tab.
    void activateMobileSessionTab(
      scope.clientRef.current,
      {
        worktree: `id:${result.worktree}`,
        tabId: launch.landed.id,
        notifyClients: false,
        navigation: 'caller',
        intent: 'user'
      },
      scope.sessionRelay
    ).catch(() => {})
  }
}
