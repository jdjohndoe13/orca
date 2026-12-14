import { getLocalWorktreeScanGeneration } from './local-worktree-scan-generation'
import type { GitWorktreeInfo } from '../../../shared/worktree/types'
import type {
  WorktreeAdminProbeResult,
  WorktreeCatalogFlightPlan,
  WorktreeCatalogObservation,
  WorktreeCatalogRequirement
} from './repo-worktree-catalog-observation'
import {
  createDelayedFlight,
  MAX_TRAILING_FLIGHT_COOLDOWN_MS,
  publishCatalogObservation,
  runCatalogScanFlight,
  trailingFlightCooldownMs
} from './repo-worktree-catalog-verification'

export type Flight = {
  promise: Promise<WorktreeCatalogObservation | null>
  cancelDelay?: () => void
}

/** The owner fields a flight reads and writes; the owner keeps the rest and the observation registry. */
export type FlightOwner = {
  repoId: string
  revision: number
  nextFlightAt: number
  success: WorktreeCatalogObservation | null
  failure: WorktreeCatalogObservation | null
  flight: Flight | null
}

/** One scan flight for an owner: cooldown-spaced, witness-captured, published through the owner's rules. */
export function startCatalogScanFlight<E extends FlightOwner>(args: {
  entry: E
  requirement: WorktreeCatalogRequirement
  normalizeRows: (worktrees: GitWorktreeInfo[]) => GitWorktreeInfo[]
  plan: WorktreeCatalogFlightPlan
  pendingProbe: Promise<WorktreeAdminProbeResult> | null
  isLive: (entry: E) => boolean
  isCurrent: (entry: E, observation: WorktreeCatalogObservation) => boolean
  registerObservation: (observation: WorktreeCatalogObservation) => void
}): Flight {
  const {
    entry,
    requirement,
    plan,
    pendingProbe,
    normalizeRows,
    isLive,
    isCurrent,
    registerObservation
  } = args
  let flight!: Flight
  const clearFlight = (): void => {
    if (entry.flight === flight) {
      entry.flight = null
    }
  }
  const launch = (
    probeOverride: Promise<WorktreeAdminProbeResult> | null
  ): Promise<WorktreeCatalogObservation | null> => {
    if (!isLive(entry)) {
      clearFlight()
      return Promise.resolve(null)
    }
    // Capture before Git can yield so a concurrent mutation is never stamped as observed.
    const startedAt = Date.now()
    return runCatalogScanFlight({
      requirement,
      plan,
      probe: probeOverride ?? requirement.verifier?.probe() ?? null,
      witness: plan.captureWitness?.(),
      startedAt,
      generation: getLocalWorktreeScanGeneration(entry.repoId),
      revision: entry.revision,
      normalizeRows,
      onCompleted: (observation) => {
        const current = isCurrent(entry, observation)
        entry.nextFlightAt = current
          ? 0
          : observation.completedAt + trailingFlightCooldownMs(startedAt, observation.completedAt)
        registerObservation(observation)
        clearFlight()
        publishCatalogObservation(entry, observation, plan, isLive(entry), current)
      }
    }).catch((error) => {
      clearFlight()
      throw error
    })
  }

  const delayMs = Math.min(
    MAX_TRAILING_FLIGHT_COOLDOWN_MS,
    Math.max(0, entry.nextFlightAt - Date.now())
  )
  if (delayMs === 0) {
    flight = { promise: launch(pendingProbe) }
  } else {
    const delayed = createDelayedFlight(
      delayMs,
      () => {
        flight.cancelDelay = undefined
        return launch(null)
      },
      () => {
        flight.cancelDelay = undefined
        clearFlight()
      }
    )
    flight = {
      promise: delayed.promise.catch((error) => {
        clearFlight()
        throw error
      }),
      cancelDelay: delayed.cancelDelay
    }
  }
  entry.flight = flight
  return flight
}
