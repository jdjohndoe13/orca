import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { removeTree } from '../../../../shared/file-write/windows-transient-lock-removal'
import type { Repo } from '../../../../shared/repository/repo-types'
import { composeWorktreeId } from '../../../../shared/worktree/id'
import { gitListingDrivePathSpelling } from '../../../git/worktrees/catalog/worktree-path-comparison'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { Store } from '../../../persistence/loading-store/store'
import { mergeWorktreeMetaForWrite } from '../../../persistence/loading-store/worktree-metadata/worktree-meta-write-normalization'
import { dropWorkspacesTheListingInvalidates } from '../../../persistence/restoring-sessions/invalid-workspace-layout-purge'
import { setWorktreeCatalogRouteResolver } from '../../../workspaces/catalog/repo-worktree-catalog-route'
import { partialRuntimeStore } from '../../../runtime/construction/test-context/runtime-store-partial-fixture'
import { installRealWorkerThreadChildProcesses } from '../../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import {
  disposeWorktreeBaseDirectoryWatchers,
  setWorktreeBaseDirectoryWatcherSyncContext,
  syncWorktreeBaseDirectoryWatchers
} from '../creation/worktree-base-directory-watcher'
import { listDetectedWorktreesForCapturedRepo } from './detected-provider-listing'
import { registerWorktreeChangeInvalidator } from './worktree-change-invalidators'
import { invalidateDetectedWorktreeScanCache } from './detected-worktree-scan-cache'
import { closeAllWatchers } from '../../filesystem/watchers/filesystem-watcher-shutdown'
import { registerFilesystemWatcherHandlers } from '../../filesystem/watchers/filesystem-watcher-handlers'
import { rewatchLocalRootAfterRemount } from '../../filesystem/watchers/filesystem-watcher-local-subscription'
import { WatcherProcessFailure } from '../../filesystem/watcher-process/parcel-watcher-process-failure'

const { subscribeViaWatcherProcess } = vi.hoisted(() => ({
  subscribeViaWatcherProcess: vi.fn(async (_path: string) => ({ unsubscribe: async () => {} }))
}))

vi.mock('electron', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ipcMain: { handle: vi.fn() }
}))

// Keep real filesystem and Git IO. Stub the native watcher child, which is hosted by Electron.
vi.mock('../../filesystem/watcher-process/parcel-watcher-process', () => ({
  subscribeViaWatcherProcess,
  disposeWatcherProcess: async () => {},
  setSharedWatcherDeliveryStallListener: () => {}
}))

import { ipcMain } from 'electron'

const git = promisify(execFile)

// The system git config (e.g. Git for Windows ships core.fsmonitor=true) makes `git commit`
// and the re-listing's read-only commands spawn a detached `git fsmonitor--daemon` whose working
// directory is the repo. On Windows that open handle blocks the drive rename below (Linux lets you
// rename a directory that is a process's cwd, so CI passes). Inject core.fsmonitor=false as a
// command-line override for every git child this test spawns, so no daemon ever holds the tree.
process.env.GIT_CONFIG_COUNT = '1'
process.env.GIT_CONFIG_KEY_0 = 'core.fsmonitor'
process.env.GIT_CONFIG_VALUE_0 = 'false'

installRealWorkerThreadChildProcesses()

it('re-lists the repo and resyncs Files when a missing drive appears', async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'orca-volume-recovery-')))
  const drive = join(scratch, 'drive')
  const offline = join(scratch, 'offline')
  const mountDirectory = join(scratch, 'mount-directory')
  const repoPath = join(drive, 'project')
  const linkedPath = join(drive, 'linked')
  const folderPath = join(drive, 'folder')
  const racePath = join(scratch, 'disappears-during-subscribe')
  const raceOffline = join(scratch, 'offline-during-subscribe')
  // The listing (and the stored worktree ids) spell a Windows drive path as Git does (`C:/…`,
  // see gitListingDrivePathSpelling / #57602); the offline metadata-fallback and the re-listed
  // rows both use that spelling, so the assertions must expect it too. It is a no-op on POSIX.
  // The filesystem watchers and fs:changed events stay on the native (`C:\…`) spelling, because
  // getLocalWatcherRoot normalizes every watch path through path.win32.resolve before emitting.
  const repoListingPath = gitListingDrivePathSpelling(repoPath)
  const linkedListingPath = gitListingDrivePathSpelling(linkedPath)
  const repo: Repo = {
    id: 'volume-recovery',
    path: repoListingPath,
    displayName: 'Project',
    badgeColor: 'blue',
    addedAt: 0,
    kind: 'git'
  }
  const linkedId = composeWorktreeId(repo.id, linkedListingPath)
  const metadata = {
    [linkedId]: mergeWorktreeMetaForWrite(undefined, { displayName: 'Task' })
  }
  const fixtureStore = partialRuntimeStore({
    getRepos: () => [repo],
    getRepo: (id) => (id === repo.id ? repo : undefined),
    getProjectHostSetups: () => [],
    getAllWorktreeMeta: () => metadata,
    setWorktreeMeta: (target, updates) => {
      const next = mergeWorktreeMetaForWrite(metadata[target.id], updates)
      metadata[target.id] = next
      return next
    },
    getSettings: () => ({ workspaceDir: join(scratch, 'orca-workspaces') })
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The fixture provides the store reads and metadata writes used by this listing.
  const store = fixtureStore as unknown as Store
  const sender = {
    id: 1,
    isDestroyed: () => false,
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn()
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The catalog watcher uses only the window lifetime and its WebContents sender in this fixture.
  const mainWindow = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow
  const list = () => listDetectedWorktreesForCapturedRepo(store, repo, () => true)
  const stopInvalidation = registerWorktreeChangeInvalidator(invalidateDetectedWorktreeScanCache)
  setWorktreeCatalogRouteResolver(null)
  try {
    await mkdir(repoPath, { recursive: true })
    await git('git', ['init', '-qb', 'outer'], { cwd: scratch })
    await git('git', ['init', '-qb', 'main'], { cwd: repoPath })
    await git(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-qm',
        'seed'
      ],
      { cwd: repoPath }
    )
    await git('git', ['worktree', 'add', '-qb', 'task', linkedPath], { cwd: repoPath })
    await mkdir(folderPath)
    await writeFile(join(repoPath, 'README.md'), 'file on the drive')
    await writeFile(join(linkedPath, 'example.txt'), 'file on the drive')
    await rename(drive, offline)

    const initial = await list()
    expect(initial).toMatchObject({
      authoritative: false,
      source: 'metadata-fallback',
      worktrees: expect.arrayContaining([
        expect.objectContaining({ path: repoListingPath }),
        expect.objectContaining({ path: linkedListingPath })
      ])
    })
    const removeWorkspaceSessionStateForWorktrees = vi.fn()
    dropWorkspacesTheListingInvalidates(
      {
        getRepos: () => [repo],
        getAllWorkspaceSessionPartitionIds: () => [LOCAL_EXECUTION_HOST_ID],
        getWorkspaceSession: () => ({
          activeRepoId: repo.id,
          activeWorktreeId: linkedId,
          activeTabId: null,
          tabsByWorktree: { [linkedId]: [] },
          terminalLayoutsByTabId: {}
        }),
        removeWorkspaceSessionStateForWorktrees
      },
      initial
    )
    expect(removeWorkspaceSessionStateForWorktrees).not.toHaveBeenCalled()

    // The drive is fully offline here: the mount point is gone, not just empty.
    invalidateDetectedWorktreeScanCache(repo.id)
    expect(await list()).toMatchObject({ authoritative: false, source: 'metadata-fallback' })
    setWorktreeBaseDirectoryWatcherSyncContext(store, mainWindow, (paths) => {
      void Promise.all([...paths].map(rewatchLocalRootAfterRemount))
    })
    await syncWorktreeBaseDirectoryWatchers(store, mainWindow)
    // The git-root-recovery watch arms on a setTimeout(0) + async stat, so it must complete while
    // the drive is still gone (anchoring on the nearest surviving ancestor = `scratch`) *before*
    // the empty mount point is recreated. If the mkdir wins the race, armParent() anchors on the
    // empty `project`/`linked` folder — a child of the drive — and on Windows an open watch handle
    // on a child makes rename(drive, …) fail with EPERM (Linux tolerates it, so CI passes).
    // Flushing the macrotask queue deterministically lets the recovery watch arm on `scratch` first.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    // An empty mount point can remain visible while the filesystem is offline. Recreate it *after*
    // the watcher sync so the git-root-recovery watch attaches to the nearest surviving ancestor
    // (the scratch dir) rather than to the empty `project`/`linked` folders themselves.
    await mkdir(repoPath, { recursive: true })
    await mkdir(linkedPath)
    registerFilesystemWatcherHandlers()
    const filesWatch = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([name]) => name === 'fs:watchWorktree')?.[1]
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The captured watch handler only reads sender from the IPC event.
    const request = { sender } as unknown as IpcMainInvokeEvent
    expect(await filesWatch?.(request, { worktreePath: repoPath })).toBe('watching')
    expect(await filesWatch?.(request, { worktreePath: linkedPath })).toBe('watching')
    expect(await filesWatch?.(request, { worktreePath: folderPath })).toBe('deferred')
    expect(await readdir(repoPath)).toEqual([])
    await expect(readdir(folderPath)).rejects.toMatchObject({ code: 'ENOENT' })

    await mkdir(racePath)
    subscribeViaWatcherProcess.mockImplementationOnce(async (path) => {
      await rename(path, raceOffline)
      throw new WatcherProcessFailure('Native subscribe failed', 'subscription', 'subscribe_failed')
    })
    expect(await filesWatch?.(request, { worktreePath: racePath })).toBe('deferred')
    await rename(raceOffline, racePath)
    await rename(drive, mountDirectory)
    await rename(offline, drive)
    await vi.waitFor(
      () => {
        expect(sender.send).toHaveBeenCalledWith('worktrees:changed', { repoId: repo.id })
        for (const worktreePath of [repoPath, linkedPath, folderPath, racePath]) {
          expect(sender.send).toHaveBeenCalledWith('fs:changed', {
            worktreePath,
            events: [{ kind: 'overflow', absolutePath: worktreePath }],
            resync: true
          })
        }
      },
      { timeout: 12_000 }
    )

    expect(await list()).toMatchObject({
      authoritative: true,
      worktrees: expect.arrayContaining([
        expect.objectContaining({ path: repoListingPath }),
        expect.objectContaining({ path: linkedListingPath, branch: 'refs/heads/task' })
      ])
    })
    expect(await readdir(repoPath)).toContain('README.md')
    expect(await readdir(linkedPath)).toContain('example.txt')
  } finally {
    await disposeWorktreeBaseDirectoryWatchers()
    await closeAllWatchers()
    stopInvalidation()
    await removeTree(scratch)
  }
})
