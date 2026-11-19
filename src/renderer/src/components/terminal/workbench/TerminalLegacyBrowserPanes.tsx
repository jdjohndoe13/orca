import { Suspense } from 'react'
import { useAppStore } from '../../../store/index'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import { resolveWorkspaceRowKey } from '../../terminal-workspace-session-row'
import type { TerminalController } from './use-terminal-controller'

const BrowserPane = lazy(() => import('../../browser-pane/assemble-chrome/browser-workspace-pane'))

export function TerminalLegacyBrowserPanes({
  controller
}: {
  controller: TerminalController
}): React.JSX.Element {
  const {
    activeBrowserTabId,
    activeTabType,
    activeView,
    renderedActiveWorktreeId,
    workspaceSurfaces
  } = controller
  const activeWorktreeBrowserTabs = useAppStore((state) =>
    // Why the row key: the surface list is bare-id keyed, so a contested id's browser row —
    // host-qualified — has to be asked for by name. The active surface's host is the user's
    // own pick, which the shared resolver honors over the catalog's first-wins row.
    renderedActiveWorktreeId
      ? state.browserTabsByWorktree[resolveWorkspaceRowKey(state, renderedActiveWorktreeId)]
      : undefined
  )
  return (
    <div
      className={`relative flex-1 min-h-0 overflow-hidden ${
        activeTabType !== 'browser' ? 'hidden' : ''
      }`}
    >
      {workspaceSurfaces.map((workspace) => {
        const isVisibleWorktree =
          activeView === 'terminal' && workspace.id === renderedActiveWorktreeId
        const browserTabs = isVisibleWorktree ? (activeWorktreeBrowserTabs ?? []) : []
        if (browserTabs.length === 0) {
          return null
        }
        return (
          <div
            key={`browser-${workspace.id}`}
            className={isVisibleWorktree ? 'absolute inset-0' : 'absolute inset-0 hidden'}
            aria-hidden={!isVisibleWorktree}
          >
            {browserTabs.map((browserTab) => {
              const isBrowserActive =
                isVisibleWorktree &&
                activeTabType === 'browser' &&
                browserTab.id === activeBrowserTabId
              return (
                <div
                  key={browserTab.id}
                  className={`absolute inset-0${
                    isBrowserActive ? '' : ' pointer-events-none hidden'
                  }`}
                >
                  {isBrowserActive ? (
                    <Suspense fallback={null}>
                      <BrowserPane browserTab={browserTab} isActive={isBrowserActive} />
                    </Suspense>
                  ) : null}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
