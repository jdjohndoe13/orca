import { rmSync } from 'node:fs'
import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it, onTestFinished, vi } from 'vitest'
import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { removeTempDirs } from '../../../../shared/testing/remove-temp-dirs.test-support'
import { composeWorktreeId } from '../../../../shared/worktree/id'
import { windowsDriveSeparatorKey } from '../../../../shared/terminal/pty/lifecycle/pty-session-id-format'
import type { WorktreeMeta } from '../../../../shared/worktree/meta-types'
import { gitExecFileAsync } from '../../../git/command-runner/git-exec-file'
import { partialRuntimeStore } from '../../construction/test-context/runtime-store-partial-fixture'
import { OrcaRuntimeService } from '../../orca-runtime'
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { closeOrchestrationReader } from '../../orchestration/db/reader-worker/orchestration-reader-client'

/** The runtimes open the orchestration DB (WAL) under the harness's userData dir, where an open
 *  handle locks the directory on Windows; close them as the process's exit would so the harness's
 *  afterAll can remove the tree. */
function closeRuntimeOrchestrationDb(runtime: unknown): void {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test closes the protected DB handle the runtime itself opened.
  const holder = runtime as { _orchestrationDb: OrchestrationDb | null }
  holder._orchestrationDb?.close()
  holder._orchestrationDb = null
}

/** The last close can leave the file briefly held (a scanner or the WAL's shared-memory unmap),
 *  and the harness's own bounded removal then fails with EBUSY. This file's afterAll runs before
 *  the harness's, so remove the tree here, waiting out the lock; the condition is rmSync
 *  succeeding, so vi.waitFor is the waiter, not a wall-clock sleep. */
afterAll(async () => {
  const dir = getAppEnvironment().getPath('userData')
  await vi.waitFor(() => rmSync(dir, { recursive: true, force: true }), {
    timeout: 10_000,
    interval: 250
  })
})

function meta(instanceId: string): WorktreeMeta {
  return {
    instanceId,
    hostId: 'local',
    displayName: instanceId,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0
  }
}

it('reports the real branch and workspace name from a cold worktree cache', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-reference-cold-')))
  const runtimes: InstanceType<typeof OrcaRuntimeService>[] = []
  // The find's agent index opens the record store's journal database in the harness's userData
  // dir; its worker thread holds the file open until retired, so close it like the quit path does.
  // Dynamic import: a static one would route this suite to the node-runtime pool (sqlite scan).
  onTestFinished(async () => {
    for (const runtime of runtimes) {
      closeRuntimeOrchestrationDb(runtime)
    }
    await closeOrchestrationReader()
    const { retireAgentSessionRecordStore } =
      await import('../../agent-session/records/agent-session-record-store-slot')
    await retireAgentSessionRecordStore(async (opened) => {
      await opened?.journalDatabase.close()
    })
    await removeTempDirs([root])
  })
  const main = join(root, 'repo')
  const linked = join(root, 'b2')
  const git = (...argv: string[]) => gitExecFileAsync(argv, { cwd: root })
  await git('init', '--quiet', main)
  await git(
    '-C',
    main,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    '-c',
    `core.hooksPath=${join(root, 'no-hooks')}`,
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'base'
  )
  await git('-C', main, 'worktree', 'add', '--quiet', '-b', 'topic-two', linked)
  const repo = {
    id: 'repo',
    path: main,
    displayName: 'repo',
    badgeColor: 'blue',
    addedAt: 1,
    kind: 'git' as const
  }
  const url = 'https://github.com/acme/web/pull/44'
  // The scan spells ids from `git worktree list` output, which on Windows uses forward slashes.
  const mainId = windowsDriveSeparatorKey(composeWorktreeId(repo.id, main))
  const linkedId = windowsDriveSeparatorKey(composeWorktreeId(repo.id, linked))
  const rows: Record<string, WorktreeMeta> = {
    [mainId]: meta('root'),
    [linkedId]: {
      ...meta('b2'),
      displayName: '',
      linkedItems: [{ provider: 'github', type: 'pr', number: 44, url }]
    }
  }
  const coldRuntime = () => {
    const runtime = new OrcaRuntimeService(
      partialRuntimeStore({
        getRepos: () => [repo],
        getRepo: (id) => (id === repo.id ? repo : undefined),
        getAllWorktreeMeta: () => rows,
        getWorktreeMeta: (id) => rows[id]
      })
    )
    runtimes.push(runtime)
    return runtime
  }

  const { worktree } = await coldRuntime().listWorkspaceReferences(`path:${linked}`)
  const found = await coldRuntime().findWorkspaceReferences({ query: url })

  expect(worktree).toMatchObject({ branch: 'refs/heads/topic-two', displayName: 'topic-two' })
  expect(found.matches.map((match) => match.workspace.name)).toEqual(['topic-two'])
})
