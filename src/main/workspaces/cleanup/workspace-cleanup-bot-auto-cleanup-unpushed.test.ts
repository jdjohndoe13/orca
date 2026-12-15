import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Repo } from '../../../shared/repository/repo-types'
import type { RuntimeWorktreePsSummary } from '../../../shared/worktree/catalog/runtime-worktree-contracts'
import { composeWorktreeId } from '../../../shared/worktree/id'
import type { WorktreeMeta } from '../../../shared/worktree/meta-types'
import { getDefaultWorkspaceCleanupRules } from '../../../shared/workspace-cleanup/workspace-cleanup-policy'
import {
  evaluateWorkspaceCleanup,
  WORKSPACE_CLEANUP_RULE_GRACE_MS
} from '../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import { partialRuntimeStore } from '../../runtime/construction/test-context/runtime-store-partial-fixture'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { WorkspaceLifecycleQueue } from '../../runtime/workspaces/lifecycle/workspace-lifecycle-queue'
import { removeWorkspacesForCleanup } from './workspace-cleanup-removal-step'
import { collectWorkspaceCleanupWorkspaces } from './workspace-cleanup-run-evidence'
import { gitListingDrivePathSpelling } from '../../git/worktrees/catalog/worktree-path-comparison'
import { deleteBranchAfterWorktreeRemoval } from '../../git/worktrees/removal/worktree-branch-removal'
import { installRealWorkerThreadChildProcesses } from '../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'

const DAY_MS = 24 * 60 * 60 * 1000

const NOW = 1_800_000_000_000
const OLD_ACTIVITY = NOW - WORKSPACE_CLEANUP_RULE_GRACE_MS - 60_000
const tempDirs: string[] = []
const openDbs: { close: () => void }[] = []

// Real Git reads need a spawner: the worker entry is build output; mirror the sibling cleanup suites.
installRealWorkerThreadChildProcesses()

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function testGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com'
  }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  delete env.GIT_COMMON_DIR
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  return env
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: testGitEnv()
  }).trim()
}

function createRealGitRepoAndWorktree(options?: {
  branch?: string
  commitFeature?: boolean
  pushToRemote?: boolean
}): { repo: Repo; worktreePath: string; worktreeId: string } {
  const root = makeTempDir('orca-bot-cleanup-')
  const remotePath = join(root, 'remote.git')
  const repoPath = join(root, 'repo')
  const worktreePath = join(root, 'wt-bot')
  const branch = options?.branch ?? 'bot/task-1'
  const env = testGitEnv()
  execFileSync('git', ['init', '--bare', remotePath], { encoding: 'utf8', env })
  execFileSync('git', ['init', '-b', 'main', repoPath], { encoding: 'utf8', env })
  writeFileSync(join(repoPath, 'README.md'), 'init\n')
  git(repoPath, ['add', 'README.md'])
  git(repoPath, ['commit', '-m', 'init'])
  git(repoPath, ['remote', 'add', 'origin', remotePath])
  git(repoPath, ['push', '-u', 'origin', 'main'])
  git(repoPath, ['worktree', 'add', '-b', branch, worktreePath, 'main'])
  if (options?.commitFeature) {
    writeFileSync(join(worktreePath, 'feature.txt'), 'bot change\n')
    git(worktreePath, ['add', 'feature.txt'])
    git(worktreePath, ['commit', '-m', 'bot work'])
  }
  if (options?.pushToRemote) {
    git(worktreePath, ['push', '-u', 'origin', branch])
  }
  const repo: Repo = {
    id: 'repo-1',
    path: repoPath,
    displayName: 'app',
    badgeColor: '#000',
    addedAt: 0
  }
  // The scan spells ids from `git worktree list` output, which on Windows uses forward slashes
  // (`C:/…`, #57602); the mocked summary must carry that same spelling. A no-op on POSIX.
  const listedPath = gitListingDrivePathSpelling(worktreePath)
  return { repo, worktreePath, worktreeId: composeWorktreeId(repo.id, listedPath) }
}

function makeSummary(args: {
  worktreeId: string
  repoId: string
  path: string
  branch: string
}): RuntimeWorktreePsSummary {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of fields exercised by this test.
  return {
    workspaceKind: 'git',
    worktreeId: args.worktreeId,
    repoId: args.repoId,
    path: args.path,
    displayName: 'bot-wt',
    branch: args.branch,
    isMainWorktree: false,
    isPinned: false,
    isActive: false,
    isArchived: false,
    createdAt: OLD_ACTIVITY - 60_000,
    lastActivityAt: OLD_ACTIVITY,
    unverifiableTerminalCount: 0,
    agents: []
  } as unknown as RuntimeWorktreePsSummary
}

function seedSettledBotWorker(db: OrchestrationDb, dispatchId: string, worktreeId: string): void {
  db.db.prepare(`INSERT OR IGNORE INTO runs (id, objective) VALUES ('run-1', 'bot work')`).run()
  db.db
    .prepare(
      `INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, status, origin_ref)
       VALUES (?, 'run-1', ?, ?, 'completed', 'bot-item:item-1')`
    )
    .run(dispatchId, `task-${dispatchId}`, `worker:${dispatchId}`)
  db.db
    .prepare(
      `INSERT INTO worker_dispatches (dispatch_id, state, worktree_id, agent_terminal_handle, effects)
       VALUES (?, 'succeeded', ?, ?, ?)`
    )
    .run(
      dispatchId,
      worktreeId,
      `worker:${dispatchId}`,
      JSON.stringify([{ kind: 'worktree', id: worktreeId, action: 'created_child' }])
    )
  const createdAt = new Date(OLD_ACTIVITY - 30_000).toISOString().replace('T', ' ').slice(0, 19)
  db.db
    .prepare(
      `INSERT INTO worker_terminal_resources (
         id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle,
         ownership_state, release_state, created_at
       ) VALUES (?, ?, ?, ?, ?, 'released', 'released', ?)`
    )
    .run(`res-${dispatchId}`, dispatchId, dispatchId, worktreeId, `worker:${dispatchId}`, createdAt)
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()!.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('dedicated bot worktree 8-day removal of unpushed and ignored-only bot worktrees', () => {
  it('removes 8-day settled unmerged and ignored-only bot worktrees while keeping branches, detached commits, edits, and late recheck mutations', async () => {
    const settled = createRealGitRepoAndWorktree({ branch: 'bot/settled', commitFeature: true })
    const settledHead = git(settled.worktreePath, ['rev-parse', 'HEAD'])
    const detached = createRealGitRepoAndWorktree({ branch: 'bot/detached', commitFeature: true })
    git(detached.worktreePath, ['checkout', '--detach', 'HEAD'])
    git(detached.repo.path, ['branch', '-D', 'bot/detached'])
    const tracked = createRealGitRepoAndWorktree({ branch: 'bot/tracked', commitFeature: true })
    writeFileSync(join(tracked.worktreePath, 'feature.txt'), 'unsaved edit\n')
    const untracked = createRealGitRepoAndWorktree({ branch: 'bot/untracked', commitFeature: true })
    writeFileSync(join(untracked.worktreePath, 'draft.txt'), 'untracked\n')
    const ignoredOnly = createRealGitRepoAndWorktree({ branch: 'bot/ignored' })
    writeFileSync(join(ignoredOnly.repo.path, '.gitignore'), '.env\n')
    git(ignoredOnly.repo.path, ['add', '.gitignore'])
    git(ignoredOnly.repo.path, ['commit', '-m', 'ignore env'])
    git(ignoredOnly.worktreePath, ['merge', '--ff-only', 'main'])
    writeFileSync(join(ignoredOnly.worktreePath, '.env'), 'LOCAL_ONLY=1\n')
    const settledBase = 2_000_000_000_000
    const [now6d, now8d] = [settledBase + 6 * DAY_MS, settledBase + 8 * DAY_MS]
    const db = new OrchestrationDb(':memory:')
    openDbs.push({ close: () => db.close() })
    let dispatchSeq = 0
    const collectOne = async (
      wt: ReturnType<typeof createRealGitRepoAndWorktree>,
      branch: string,
      now: number,
      forbidRemove = false
    ) => {
      seedSettledBotWorker(db, `disp-settled-${++dispatchSeq}`, wt.worktreeId)
      const summary = {
        ...makeSummary({
          worktreeId: wt.worktreeId,
          repoId: wt.repo.id,
          path: wt.worktreePath,
          branch
        }),
        createdAt: OLD_ACTIVITY - 60_000,
        lastActivityAt: settledBase
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture provides only lastActivityAt.
      const meta = { lastActivityAt: settledBase } as unknown as WorktreeMeta
      const store = partialRuntimeStore({ getRepos: () => [wt.repo], getWorktreeMeta: () => meta })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of host services exercised by cleanup.
      const runtime = {
        getWorktreePs: async () => ({ truncated: false, worktrees: [summary] }),
        getExistingOrchestrationDb: () => db,
        listConnectedClientSessions: () => [],
        listTerminals: async () => ({ terminals: [], truncated: false }),
        getLocalProvider: () => ({ listProcesses: async () => [] }),
        workspaceLifecycle: new WorkspaceLifecycleQueue(),
        removeManagedWorktree: async () => {
          if (forbidRemove) {
            throw new Error('must not remove after mutation')
          }
          git(wt.repo.path, ['worktree', 'remove', wt.worktreePath])
          return branch
            ? deleteBranchAfterWorktreeRemoval(
                wt.repo.path,
                branch.replace(/^refs\/heads\//, ''),
                settledHead,
                {}
              )
            : {}
        }
      } as unknown as OrcaRuntimeService
      const [workspace] = await collectWorkspaceCleanupWorkspaces({
        store,
        runtime,
        globalRules: getDefaultWorkspaceCleanupRules(),
        now,
        readPairedFolderChildren: async () => ({ complete: true, children: [] })
      })
      return { workspace: workspace!, store, runtime }
    }
    const evalAt = (entry: Awaited<ReturnType<typeof collectOne>>, now: number) =>
      evaluateWorkspaceCleanup(entry.workspace.input, entry.workspace.policy, now)
    const removeOne = (entry: Awaited<ReturnType<typeof collectOne>>) =>
      removeWorkspacesForCleanup({
        runtime: entry.runtime,
        store: entry.store,
        globalRules: getDefaultWorkspaceCleanupRules,
        now: () => now8d,
        removals: [
          { workspace: entry.workspace, ref: entry.workspace.ref, reason: 'bot-workspace' }
        ]
      }).then((rows) => rows[0]!.outcome)

    const kept = { action: 'keep', cause: 'no-rule-matched' }
    const deleted = { action: 'delete', reason: 'bot-workspace' }
    // Unmerged named-branch bot worktree: kept at 6d, removed at 8d with branch preserved.
    expect(evalAt(await collectOne(settled, 'refs/heads/bot/settled', now6d), now6d)).toEqual(kept)
    const at8d = await collectOne(settled, 'refs/heads/bot/settled', now8d)
    expect(at8d.workspace.input.blockers).toContain('unpushed-commits')
    expect(evalAt(at8d, now8d)).toEqual(deleted)
    expect(await removeOne(at8d)).toEqual({
      outcome: 'removed',
      reason: 'bot-workspace',
      branchKept: 'bot/settled'
    })
    expect(existsSync(settled.worktreePath)).toBe(false)
    expect(git(settled.repo.path, ['rev-parse', '--verify', 'refs/heads/bot/settled'])).toBe(
      settledHead
    )

    // Detached unpushed, tracked edit, and untracked file stay kept at 8d.
    for (const [wt, branch] of [
      [detached, ''],
      [tracked, 'refs/heads/bot/tracked'],
      [untracked, 'refs/heads/bot/untracked']
    ] as const) {
      expect(evalAt(await collectOne(wt, branch, now8d), now8d)).toEqual(kept)
    }

    // Ignored-only bot worktree triggers ignored-files yet is removed under default policy.
    const ignored = await collectOne(ignoredOnly, 'refs/heads/bot/ignored', now8d)
    expect(ignored.workspace.input.blockers).toContain('ignored-files')
    expect(await removeOne(ignored)).toEqual({ outcome: 'removed', reason: 'bot-workspace' })
    expect(existsSync(ignoredOnly.worktreePath)).toBe(false)

    // Recheck catches both late edits and late HEAD detachment (even with a stale summary branch).
    for (const [mutation, mutate] of [
      ['dirty', (p: string) => writeFileSync(join(p, 'feature.txt'), 'late edit\n')],
      ['detach', (p: string) => git(p, ['checkout', '--detach', 'HEAD'])]
    ] as const) {
      const wt = createRealGitRepoAndWorktree({
        branch: `bot/recheck-${mutation}`,
        commitFeature: true
      })
      const entry = await collectOne(wt, `refs/heads/bot/recheck-${mutation}`, now8d, true)
      expect(evalAt(entry, now8d)).toEqual(deleted)
      mutate(wt.worktreePath)
      expect(await removeOne(entry)).toEqual({
        outcome: 'kept',
        keepCause: 'no-rule-matched',
        keptOnRecheck: true
      })
      expect(existsSync(wt.worktreePath)).toBe(true)
    }
  })
})
