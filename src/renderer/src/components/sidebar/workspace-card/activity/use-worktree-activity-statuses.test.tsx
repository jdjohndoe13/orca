// @vitest-environment happy-dom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { useAppStore } from '@/store'
import { resolveWorkspaceSessionKey } from '@/store/workspace-session-key'
import { makeTab } from '@/store/terminals/testing/terminal-tab.test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import type { LineageChildRef } from '../../../../../../shared/sidebar-list/row-types'
import {
  useHostScopedWorktreeActivityStatuses,
  worktreeActivityKey
} from './use-worktree-activity-statuses'

afterEach(cleanup)

// A collapsed parent's roll-up must not light up for a same-ID twin's agent on another paired host.
it('reads each child on its own host, so a twin on another host does not roll up', () => {
  const id = 'repo::/workspace'
  // Two hosts claim the same id, so the contested gate is on and each claimant's
  // rows live under `host|id` — the session row key the store composes.
  const catalog = {
    worktreesByRepo: {
      repo: [
        makeWorktree({ id, repoId: 'repo', hostId: 'local' }),
        makeWorktree({ id, repoId: 'repo', hostId: 'runtime:remote' })
      ]
    },
    activeWorktreeId: null,
    activeWorkspaceExecutionHostId: null
  }
  const localKey = resolveWorkspaceSessionKey(catalog, id, 'local')
  const remoteKey = resolveWorkspaceSessionKey(catalog, id, 'runtime:remote')
  useAppStore.setState({
    repos: [{ id: 'repo', path: '/workspace', displayName: 'repo', badgeColor: '', addedAt: 0 }],
    worktreesByRepo: catalog.worktreesByRepo,
    tabsByWorktree: {
      [localKey]: [makeTab({ id: 'own', worktreeId: id, ptyId: 'own-pty', title: 'Shell' })],
      [remoteKey]: [
        makeTab({ id: 'twin', worktreeId: id, ptyId: 'remote:remote@@twin', title: 'Shell' })
      ]
    },
    unifiedTabsByWorktree: {},
    ptyIdsByTabId: { own: ['own-pty'], twin: ['remote:remote@@twin'] },
    terminalLayoutsByTabId: {},
    runtimePaneTitlesByTabId: {}
  })
  useAppStore
    .getState()
    .setAgentStatus(
      'twin:1',
      { state: 'blocked', prompt: 'Confirm', agentType: 'claude' },
      undefined,
      undefined,
      { tabId: 'twin', worktreeId: id }
    )
  const local: LineageChildRef = { id, hostId: 'local' }
  const remote: LineageChildRef = { id, hostId: 'runtime:remote' }
  const { result } = renderHook(() => useHostScopedWorktreeActivityStatuses([local, remote]))
  expect(result.current.get(worktreeActivityKey(local))).not.toBe('permission')
  expect(result.current.get(worktreeActivityKey(remote))).toBe('permission')
  expect(result.current.size).toBe(2)
})
