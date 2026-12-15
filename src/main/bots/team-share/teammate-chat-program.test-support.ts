import { vi } from 'vitest'
import type { AuthorityRuntime } from '../../runtime/agent-session/lifecycle/structured-agent-session-tab-authority.test-support'

/** An explicit chat launch asks this host whether the agent's chat runtime is installed before it
 *  opens anything, and this machine may simply not have that binary — the same stub
 *  `teammate-view-channel` applies. These tests are about whose Home and tabs a launch lands in,
 *  so a host that would offer the install reads as having the runtime; every other refusal stays
 *  exactly as the host gives it. */
export function withChatProgramOnHost(rig: { runtime: AuthorityRuntime }): void {
  const readSupport = rig.runtime.getStructuredAgentSessionCreateSupport.bind(rig.runtime)
  vi.spyOn(rig.runtime, 'getStructuredAgentSessionCreateSupport').mockImplementation(
    async (...args) => {
      const support = await readSupport(...args)
      return support.reason === 'chat-program' ? { supported: true } : support
    }
  )
}
