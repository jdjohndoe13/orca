import { worktreeRemovalLifetime } from '../workspaces/removal/worktree-removal-lifetime'
import type { Store } from '../persistence/loading-store/store'

/**
 * Sweep crash-left worktree trash after the runtime is committed. Fire-and-forget:
 * the sweep never blocks serve startup, and a failure only warns.
 */
export function startWorktreeTrashSweep(profileStore: Store): void {
  void import('../workspaces/removal/worktree-trash')
    .then(async ({ collectWorktreeTrashSweepRoots, sweepStaleWorktreeTrash }) =>
      sweepStaleWorktreeTrash(
        await collectWorktreeTrashSweepRoots(profileStore.getRepos(), profileStore.getSettings(), {
          signal: worktreeRemovalLifetime.signal
        }),
        { signal: worktreeRemovalLifetime.signal }
      )
    )
    .catch((error) => {
      console.warn('[worktrees] Failed to sweep leftover worktree directories:', error)
    })
}
