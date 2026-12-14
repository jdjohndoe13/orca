import type { AgentStatusProjection } from '@/store/slices/agent-status/projection/agent-status-projection'

/**
 * Whether the focused row is this branch or one of its descendants: walk the focused row's
 * lineage chain up to this branch, stopping at the first repeat so a corrupt cycle can't spin.
 */
export function isFocusedAgentDescendantOfBranch(
  projection: AgentStatusProjection,
  focusedPaneKey: string | null,
  paneKey: string
): boolean {
  const seen = new Set<string>()
  for (
    let key = focusedPaneKey;
    key && !seen.has(key);
    key = projection.row(key)?.lineage?.parentPaneKey ?? null
  ) {
    if (key === paneKey) {
      return true
    }
    seen.add(key)
  }
  return false
}
