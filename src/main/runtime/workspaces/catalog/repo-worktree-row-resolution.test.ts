import { describe, expect, it, vi } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { Repo } from '../../../../shared/repository/repo-types'
import type { WorktreeMeta } from '../../../../shared/worktree/meta-types'
import type { GitWorktreeInfo, Worktree } from '../../../../shared/worktree/types'
import type { Store } from '../../../persistence/loading-store/store'
import { mergeWorktreeMetaForWrite } from '../../../persistence/loading-store/worktree-metadata/worktree-meta-write-normalization'
import { buildDetectedGitWorktrees } from '../../../ipc/worktrees/listing/ssh-worktree-fallback'
import type { WorktreeCatalogObservation } from '../../../workspaces/catalog/repo-worktree-catalog-observation'
import {
  projectRepoWorktreeRows,
  resolveRepoWorktreeRows,
  scanRepoWorktreeRows,
  type RepoWorktreeRowDeps
} from './repo-worktree-row-resolution'
import type { RuntimeWorktreeScanResult } from './repo-worktree-resolution-scan'
import { runtimeResultForObservation } from './runtime-worktree-catalog-read'
import { resolveScopedWorktreeIdRow } from './scoped-worktree-row-resolution'
import { holdInFlightWorktreeCreate } from '../../../workspaces/creation/worktree-create-in-flight'
import type { HostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import {
  pendingWorktreeRemovals,
  recordedWorktreeRemovals,
  finishedWorktreeRemovals
} from '../../../workspaces/removal/worktree-removal-table'

const repo: Repo = {
  id: 'repo-orca',
  path: '/work/orca',
  displayName: 'orca',
  badgeColor: '#737373',
  addedAt: 1,
  kind: 'git'
}

function checkout(path: string, branch: string, isMainWorktree = false): GitWorktreeInfo {
  return { path, head: `head-${branch}`, branch, isBare: false, isMainWorktree }
}

function createHarness(options: {
  scanRepo: RepoWorktreeRowDeps['scanRepo']
  getCachedSuccessfulScan?: RepoWorktreeRowDeps['getCachedSuccessfulScan']
  initialMeta?: Record<string, Partial<WorktreeMeta>>
}) {
  const meta = new Map<string, WorktreeMeta>()
  for (const [id, partial] of Object.entries(options.initialMeta ?? {})) {
    meta.set(
      id,
      mergeWorktreeMetaForWrite(undefined, {
        hostId: LOCAL_EXECUTION_HOST_ID,
        instanceId: `instance:${id}`,
        sortOrder: 0,
        ...partial
      })
    )
  }
  const removeWorktreeLineage = vi.fn()
  const store = {
    getRepos: () => [repo],
    getRepo: (id: string) => (id === repo.id ? repo : undefined),
    getProjects: () => [],
    getSettings: () => ({}),
    getAllWorktreeMeta: () => Object.fromEntries(meta),
    getAllWorktreeMetaForHost: () => Object.fromEntries(meta),
    getWorktreeMeta: (id: string) => meta.get(id),
    getWorktreeMetaForHost: (id: string, hostId: ExecutionHostId) => {
      const row = meta.get(id)
      return row && (!row.hostId || row.hostId === hostId) ? row : undefined
    },
    setWorktreeMeta: (target: { id: string; hostId: ExecutionHostId }) => {
      const row = mergeWorktreeMetaForWrite(meta.get(target.id), {
        hostId: target.hostId,
        instanceId: `instance:${target.id}`,
        sortOrder: 0
      })
      meta.set(target.id, row)
      return row
    },
    getAllWorktreeLineage: () => ({
      [`${repo.id}::/work/orca/wt-a`]: { parentWorktreeId: `${repo.id}::/work/orca` }
    }),
    getAllWorkspaceLineage: () => ({}),
    removeWorktreeLineage
  }
  const deps: RepoWorktreeRowDeps = {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the resolver reads only the accessors above.
    store: store as unknown as RepoWorktreeRowDeps['store'],
    scanRepo: options.scanRepo,
    ...(options.getCachedSuccessfulScan
      ? { getCachedSuccessfulScan: options.getCachedSuccessfulScan }
      : {}),
    listFolderWorkspaces: () => []
  }
  return { deps, removeWorktreeLineage }
}

describe('scanRepoWorktreeRows transient failure fallback', () => {
  it('restores last-known cached rows on transient failure without pruning lineage', async () => {
    const cachedWorktrees = [
      checkout('/work/orca', 'refs/heads/main', true),
      checkout('/work/orca/wt-a', 'refs/heads/feat-a')
    ]
    const { deps, removeWorktreeLineage } = createHarness({
      scanRepo: async () => ({ ok: false, worktrees: [] }),
      getCachedSuccessfulScan: () => ({ ok: true, worktrees: cachedWorktrees })
    })

    const scan = await scanRepoWorktreeRows(deps, repo, new Map())
    expect(scan.ok).toBe(false)
    expect(scan.worktrees.map((w) => w.path)).toEqual(['/work/orca', '/work/orca/wt-a'])
    expect(removeWorktreeLineage).not.toHaveBeenCalled()

    const resolved = await resolveScopedWorktreeIdRow(deps, `${repo.id}::/work/orca/wt-a`)
    expect(resolved?.id).toBe(`${repo.id}::/work/orca/wt-a`)
    expect(resolved?.path).toBe('/work/orca/wt-a')
  })

  it('falls back to non-archived stored metadata when no cached scan exists and never resurrects archived or deleted rows', async () => {
    let nextResult: RuntimeWorktreeScanResult = { ok: false, worktrees: [] }
    const { deps } = createHarness({
      scanRepo: async () => nextResult,
      initialMeta: {
        [`${repo.id}::/work/orca`]: {},
        [`${repo.id}::/work/orca/wt-live`]: {},
        [`${repo.id}::/work/orca/wt-archived`]: {
          archivedCheckout: { branch: 'feat-archived', archivedAt: 1 }
        }
      }
    })

    // Transient failure preserves live stored worktrees and omits archived ones.
    const live = await resolveScopedWorktreeIdRow(deps, `${repo.id}::/work/orca/wt-live`)
    expect(live?.path).toBe('/work/orca/wt-live')
    const archived = await resolveScopedWorktreeIdRow(deps, `${repo.id}::/work/orca/wt-archived`)
    expect(archived).toBeNull()

    // Confirmed true-empty repo stays empty and does not resurrect stored rows.
    nextResult = { ok: false, worktrees: [], trueEmpty: true }
    const emptyScan = await scanRepoWorktreeRows(deps, repo, new Map())
    expect(emptyScan.ok).toBe(false)
    expect(emptyScan.worktrees).toEqual([])
    expect(await resolveScopedWorktreeIdRow(deps, `${repo.id}::/work/orca/wt-live`)).toBeNull()

    // Authoritative scan confirming wt-live was removed drops it.
    nextResult = { ok: true, worktrees: [checkout('/work/orca', 'refs/heads/main', true)] }
    expect(await resolveScopedWorktreeIdRow(deps, `${repo.id}::/work/orca/wt-live`)).toBeNull()
    expect((await resolveScopedWorktreeIdRow(deps, `${repo.id}::/work/orca`))?.path).toBe(
      '/work/orca'
    )
  })
})

describe('scanRepoWorktreeRows while a checkout is being created', () => {
  const rows = [
    checkout('/work/orca', 'refs/heads/main', true),
    checkout('/work/orca/wt-new', 'refs/heads/feat-new')
  ]

  it.each([
    [
      'last-good rows of a failed scan',
      { scanRepo: async () => ({ ok: false as const, worktrees: rows }) }
    ],
    [
      'cached rows a failed scan falls back to',
      {
        scanRepo: async () => ({ ok: false as const, worktrees: [] }),
        getCachedSuccessfulScan: () => ({ ok: true as const, worktrees: rows })
      }
    ]
  ])('hides it from the %s', async (_, options) => {
    const release = await holdInFlightWorktreeCreate(repo.id, '/work/orca/wt-new')
    try {
      const { deps } = createHarness(options)
      const scan = await scanRepoWorktreeRows(deps, repo, new Map())
      expect(scan.worktrees.map((w) => w.path)).toEqual(['/work/orca'])
      expect(await resolveScopedWorktreeIdRow(deps, `${repo.id}::/work/orca/wt-new`)).toBeNull()
    } finally {
      release()
    }
  })
})

describe('runtimeResultForObservation', () => {
  it('distinguishes confirmed true-empty from transient failed observations', () => {
    const base: Omit<WorktreeCatalogObservation, 'outcome'> = {
      startedAt: 1,
      completedAt: 2,
      generation: 0,
      revision: 0,
      adminFingerprint: null,
      startedBy: 'runtime',
      witness: undefined,
      confirmedAt: 2
    }

    const trueEmpty = runtimeResultForObservation({ ...base, outcome: { kind: 'true-empty' } })
    expect(trueEmpty).toEqual({ ok: false, worktrees: [], trueEmpty: true })

    const failed = runtimeResultForObservation({
      ...base,
      outcome: { kind: 'failed', error: new Error('Git command timed out') }
    })
    expect(failed).toEqual({ ok: false, worktrees: [] })
  })
})

// --- Fork (multi-host contested worktree ids, STA-4343): host-qualified resolution + spelling reconciliation. ---

function repoRow(
  id: string,
  path: string,
  options: Pick<Repo, 'connectionId' | 'executionHostId' | 'kind'> = {}
): Repo {
  return {
    id,
    path,
    displayName: id,
    badgeColor: 'blue',
    addedAt: 1,
    ...options
  }
}

function gitWorktree(path: string): GitWorktreeInfo {
  return {
    path,
    head: 'abc123',
    branch: 'refs/heads/feature',
    isBare: false,
    isMainWorktree: false
  }
}

function createDeps(repos: Repo[]): RepoWorktreeRowDeps & {
  store: Store
  metaById: Record<string, WorktreeMeta>
  scanRepo: ReturnType<typeof vi.fn<RepoWorktreeRowDeps['scanRepo']>>
  listFolderWorkspaces: ReturnType<typeof vi.fn<RepoWorktreeRowDeps['listFolderWorkspaces']>>
} {
  const metaById: Record<string, WorktreeMeta> = {}
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a partial store mock; the code under test reads only the members it defines.
  const store = {
    getRepos: () => repos,
    getAllWorktreeMeta: () => metaById,
    getAllWorktreeLineage: () => ({}),
    getProjects: () => [],
    getSettings: () => ({}),
    setWorktreeMeta: ({ id: worktreeId }: HostWorktreeTarget, updates: Partial<WorktreeMeta>) => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the metaById fixture is seeded with complete WorktreeMeta rows before any update is applied.
      const next = { ...metaById[worktreeId], ...updates } as WorktreeMeta
      metaById[worktreeId] = next
      return next
    }
  } as unknown as Store
  const scanRepo = vi.fn<RepoWorktreeRowDeps['scanRepo']>(async (owner) => ({
    ok: true,
    worktrees: [gitWorktree(owner.id === 'unrelated' ? '/unrelated/worktree' : '/same/worktree')]
  }))
  const listFolderWorkspaces = vi.fn<RepoWorktreeRowDeps['listFolderWorkspaces']>(() => [])
  return { store, metaById, scanRepo, listFolderWorkspaces }
}

describe('host-qualified scoped worktree resolution', () => {
  it('does not project another host metadata onto a colliding scoped row', async () => {
    const deps = createDeps([
      repoRow('shared', '/local/repo', { executionHostId: 'local' }),
      repoRow('shared', '/remote/repo', {
        connectionId: 'builder',
        executionHostId: 'ssh:builder'
      })
    ])
    const worktreeId = 'shared::/same/worktree'
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture omits unrelated required WorktreeMeta fields; the resolver only reads the fields present here.
    deps.metaById[worktreeId] = {
      displayName: 'local workspace',
      hostId: 'local',
      instanceId: 'local-instance',
      preserveBranchOnDelete: true
    } as WorktreeMeta

    await expect(
      resolveScopedWorktreeIdRow(deps, worktreeId, 'ssh:builder')
    ).resolves.toMatchObject({
      id: worktreeId,
      hostId: 'ssh:builder',
      displayName: 'feature'
    })
  })

  it('does not stamp a host-stamped bare row onto a second host at a stale single-owner count', async () => {
    // Two paired hosts publish this id, but only one repo row for the id is registered here,
    // so the owner count still reads 1 — the bare row's own hostId must veto the fallback.
    const deps = createDeps([
      repoRow('shared', '/remote/repo', { executionHostId: 'runtime:win-b' })
    ])
    const worktreeId = 'shared::/same/worktree'
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Fixture omits unrelated required WorktreeMeta fields; the resolver only reads the fields present here.
    deps.metaById[worktreeId] = {
      displayName: 'issue-3.5-wip',
      hostId: 'runtime:win-a',
      instanceId: 'win-a-instance'
    } as unknown as WorktreeMeta

    const rows = await resolveRepoWorktreeRows(
      deps,
      deps.store.getRepos()[0]!,
      deps.metaById,
      new Map(),
      1
    )

    expect(rows[0]).toMatchObject({ hostId: 'runtime:win-b', displayName: 'feature' })
  })

  it('stamps a second host from its per-host entry when the bare row names another host', async () => {
    const deps = createDeps([
      repoRow('shared', '/remote/repo', { executionHostId: 'runtime:win-b' })
    ])
    const worktreeId = 'shared::/same/worktree'
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Fixture omits unrelated required WorktreeMeta fields; the resolver only reads the fields present here.
    deps.metaById[worktreeId] = {
      displayName: 'issue-3.5-wip',
      hostId: 'runtime:win-a',
      instanceId: 'win-a-instance'
    } as unknown as WorktreeMeta
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Fixture omits unrelated required WorktreeMeta fields; the resolver only reads the fields present here.
    const winBMeta = {
      displayName: 'win-b workspace',
      hostId: 'runtime:win-b',
      instanceId: 'win-b-instance'
    } as unknown as WorktreeMeta
    ;// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the store stub is a partial mock; adding the member this test needs is the whole point of the extension.
    (
      deps.store as Store & {
        getWorktreeMetaForHost: () => WorktreeMeta
      }
    ).getWorktreeMetaForHost = () => winBMeta

    const rows = await resolveRepoWorktreeRows(
      deps,
      deps.store.getRepos()[0]!,
      deps.metaById,
      new Map(),
      1
    )

    expect(rows[0]).toMatchObject({
      hostId: 'runtime:win-b',
      displayName: 'win-b workspace',
      instanceId: 'win-b-instance'
    })
  })

  it('resolves only the selected folder-workspace owner without scanning Git providers', async () => {
    const local = repoRow('folders', '/local/folders', {
      kind: 'folder',
      executionHostId: 'local'
    })
    const remote = repoRow('folders', '/remote/folders', {
      kind: 'folder',
      connectionId: 'builder',
      executionHostId: 'ssh:builder'
    })
    const deps = createDeps([
      local,
      remote,
      repoRow('unrelated', '/unrelated/repo')
    ])
    const worktreeId = 'folders::/shared/folder'
    deps.listFolderWorkspaces.mockImplementation((owner) =>
      owner === remote
        ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture omits unrelated required Worktree fields; the resolver only reads the fields present here.
          ([
            // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture omits unrelated required Worktree fields; the resolver only reads the fields present here.
            {
              id: worktreeId,
              repoId: owner.id,
              path: '/shared/folder',
              head: '',
              branch: '',
              isBare: false,
              isMainWorktree: false,
              displayName: 'folder',
              comment: '',
              hostId: 'ssh:builder'
            } as unknown as Worktree
          ] as Worktree[])
        : []
    )

    await expect(
      resolveScopedWorktreeIdRow(deps, worktreeId, 'ssh:builder')
    ).resolves.toMatchObject({ id: worktreeId, hostId: 'ssh:builder' })
    expect(deps.listFolderWorkspaces).toHaveBeenCalledExactlyOnceWith(remote, 2)
    expect(deps.scanRepo).not.toHaveBeenCalled()
  })
})

/** Normalize id-selector paths like path selectors so UI removal resolves the same host-qualified row as CLI (#16243). */
describe('scoped worktree id resolution across path spellings (#16243)', () => {
  it('refuses rather than guessing when two rows spell one path', async () => {
    const owner = repoRow('shared', '/local/repo', { executionHostId: 'local' })
    const deps = createDeps([owner])
    deps.scanRepo.mockImplementation(async () => ({
      ok: true,
      worktrees: [gitWorktree('/same/worktree'), gitWorktree('/same//worktree')]
    }))

    await expect(
      resolveScopedWorktreeIdRow(deps, 'shared::/same/worktree/', 'local')
    ).resolves.toBeNull()
  })

  // #15598/#15616: the backslash spelling is what a pre-restart Windows registration recorded.
  it('resolves a Windows backslash id against the forward-slash spelling git reports', async () => {
    const path = 'D:/Agentic/game2/battle-core'
    const owner = repoRow('shared', 'D:/Agentic/game2', { executionHostId: 'runtime:windows' })
    const deps = createDeps([owner])
    deps.scanRepo.mockImplementation(async () => ({ ok: true, worktrees: [gitWorktree(path)] }))

    await expect(
      resolveScopedWorktreeIdRow(deps, 'shared::D:\\Agentic\\game2\\battle-core', 'runtime:windows')
    ).resolves.toMatchObject({ id: `shared::${path}`, path })
  })
})

describe('folder-to-Git checkout identity', () => {
  it.each([
    ['C:\\projects\\draft', 'C:/projects/draft'],
    ['C:\\projects\\draft', 'c:/projects/draft']
  ])(
    'preserves the live folder locator %s in desktop and runtime listings',
    async (folderPath, gitPath) => {
      const owner = {
        ...repoRow('folder', folderPath),
        kind: 'git' as const,
        folderUpgradeGitRootPath: gitPath
      }
      const deps = createDeps([owner])
      const oldId = `folder::${folderPath}`
      const metadata = mergeWorktreeMetaForWrite(undefined, {
        hostId: 'local',
        instanceId: 'existing-omp',
        comment: 'keep me'
      })
      deps.metaById[oldId] = metadata
      Object.assign(deps.store, { getProjectHostSetups: () => [] })
      deps.scanRepo.mockResolvedValue({ ok: true, worktrees: [gitWorktree(gitPath)] })

      const detected = buildDetectedGitWorktrees(deps.store, owner, [gitWorktree(gitPath)])
      const rows = await resolveRepoWorktreeRows(deps, owner, deps.metaById, new Map())
      for (const result of [detected, rows]) {
        expect(result).toHaveLength(1)
        expect(result[0]).toMatchObject({
          id: oldId,
          path: folderPath,
          instanceId: 'existing-omp',
          comment: 'keep me'
        })
      }
      expect(Object.keys(deps.metaById)).toEqual([oldId])
    }
  )
})

describe('durable removal projection onto cached host rows', () => {
  it('retires admitted rows without another scan and fences old rows after cleanup, only on their host', async () => {
    const local = repoRow('shared', '/local/repo', { executionHostId: 'local' })
    const remote = repoRow('shared', '/remote/repo', { executionHostId: 'ssh:builder' })
    const deps = createDeps([local, remote])
    const scan = await scanRepoWorktreeRows(deps, local, new Map())
    const id = 'shared::/same/worktree'
    const record = {
      worktreeId: id,
      repoId: local.id,
      repoPath: local.path,
      worktreePath: '/same/worktree',
      branch: 'feature',
      head: 'abc123',
      deleteBranch: false,
      force: false,
      requestedAt: 1
    }
    pendingWorktreeRemovals.set(id, record)
    try {
      expect(projectRepoWorktreeRows(deps, local, scan, {})).toMatchObject([{ id }])
      expect(projectRepoWorktreeRows(deps, local, scan, {})[0].removalRecorded).toBeUndefined()
      recordedWorktreeRemovals.add(record)
      expect(projectRepoWorktreeRows(deps, local, scan, {})).toMatchObject([
        { id, removing: true, removalRecorded: true }
      ])
      expect(projectRepoWorktreeRows(deps, remote, scan, {})[0].removalRecorded).toBeUndefined()
      pendingWorktreeRemovals.delete(id)
      finishedWorktreeRemovals.add(record)
      expect(projectRepoWorktreeRows(deps, local, scan, {})).toEqual([])
      expect(projectRepoWorktreeRows(deps, remote, scan, {})).toMatchObject([{ id }])
    } finally {
      pendingWorktreeRemovals.delete(id)
    }
  })
})
