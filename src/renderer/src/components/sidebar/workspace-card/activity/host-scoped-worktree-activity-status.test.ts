import { expect, it } from 'vitest'
import { useAppStore } from '@/store'
import { resolveWorkspaceSessionKey } from '@/store/workspace-session-key'
import { makeTab } from '@/store/terminals/testing/terminal-tab.test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { selectWorktreeActivityStatus } from './use-worktree-activity-status'

// Two hosts claim the same id, so the contested gate is on and every claimant's
// rows live under `host|id` — the session row key the store composes, not the
// bare id (which no card reads for a contested id).
it('keeps same-ID workspace activity separate by host, including terminal-only activity', () => {
  const id = 'repo::/workspace'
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
      [localKey]: [
        makeTab({ id: 'own', worktreeId: id, ptyId: 'own-pty', title: '⠋ Claude Code' })
      ],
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
  let state = useAppStore.getState()
  expect(selectWorktreeActivityStatus(state, id, 'local')).toBe('working')
  expect(selectWorktreeActivityStatus(state, id, 'runtime:remote')).toBe('permission')
  expect(selectWorktreeActivityStatus(state, id, 'local')).toBe('working')

  useAppStore.setState({
    tabsByWorktree: {
      [localKey]: [makeTab({ id: 'own', worktreeId: id, ptyId: 'own-pty', title: 'Shell' })],
      [remoteKey]: [
        makeTab({ id: 'twin', worktreeId: id, ptyId: 'remote:remote@@twin', title: 'Shell' })
      ]
    }
  })
  useAppStore
    .getState()
    .setAgentStatus(
      'twin:1',
      { state: 'working', prompt: 'Continue', agentType: 'claude' },
      undefined,
      undefined,
      { tabId: 'twin', worktreeId: id }
    )
  state = useAppStore.getState()
  expect(selectWorktreeActivityStatus(state, id, 'runtime:remote')).toBe('working')
  expect(selectWorktreeActivityStatus(state, id, 'local')).toBe('active')
})
