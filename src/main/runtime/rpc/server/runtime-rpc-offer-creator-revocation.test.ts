import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { RemoteRuntimeSharedControlConnection } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-connection'
import { parsePairingCode } from '../../../../shared/remote-runtime/pairing/pairing'
import { pairedRuntimeConnectionFromOffer } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { OrcaRuntimeService } from '../../orca-runtime'
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { closeOrchestrationReader } from '../../orchestration/db/reader-worker/orchestration-reader-client'
import { observeWorkerThreads } from '../../../worker-threads/worker-thread-spawn'
import { runWithActiveRpcCaller } from '../callers/active-call'
import { noteCallerOpenedTerminal } from './pairing/paired-terminal-creators'
import { DeviceRegistry } from './pairing/device-registry'
import { OrcaRuntimeRpcServer } from './runtime-rpc'
import { readRuntimeMetadata } from './runtime-metadata'
import { sendRequest } from './runtime-rpc-test-harness'

/** The revoke's settle side effect opens the orchestration DB and its receipt writes can push the
 *  WAL past the checkpoint thread's spawn threshold. That thread opens the database beside the
 *  main handle, and closing the handle kills it with terminate() — which can leave its own
 *  connection open for the rest of the process, locking the harness's directory. Retirement closes
 *  the connection, so wait for the thread to retire before closing the main handle. */
const checkpointThread = { started: false, retired: false }
observeWorkerThreads({
  beforeSpawn: () => {},
  spawned: (worker, role) => {
    if (role !== 'orca-orchestration-checkpoint') {
      return
    }
    checkpointThread.started = true
    worker.once('exit', () => {
      checkpointThread.retired = true
    })
  }
})

async function retireCheckpointThread(): Promise<void> {
  if (!checkpointThread.started) {
    return
  }
  // Retirement follows the last commit by the thread's idle window; the cap keeps a wedged thread
  // from hanging the file, where the afterAll guard below still bounds the removal.
  await vi
    .waitFor(
      () => {
        if (!checkpointThread.retired) {
          throw new Error('the orchestration checkpoint thread has not exited')
        }
      },
      { timeout: 13_000, interval: 100 }
    )
    .catch(() => {})
}

/** The runtime opens the orchestration DB (WAL) under the harness's userData dir, where an open
 *  handle locks the directory on Windows; close it as the process's exit would so the harness's
 *  afterAll can remove the tree. */
function closeRuntimeOrchestrationDb(runtime: unknown): void {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test closes the protected DB handle the runtime itself opened.
  const holder = runtime as { _orchestrationDb: OrchestrationDb | null }
  holder._orchestrationDb?.close()
  holder._orchestrationDb = null
}

describe('revoking a paired client', () => {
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

  it('reports an unavailable pairing registry without implying access was removed', async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), 'orca-unavailable-pairings-'))
    const runtime = new OrcaRuntimeService()
    const server = new OrcaRuntimeRpcServer({
      runtime,
      userDataPath,
      enableWebSocket: false
    })
    await server.start()
    try {
      const metadata = readRuntimeMetadata(userDataPath)!
      for (const [method, params] of [
        ['pairing.listDevices', undefined],
        ['pairing.revokeDevice', { deviceId: 'saved-device' }]
      ]) {
        expect(
          await sendRequest(metadata.transports[0]!.endpoint, {
            id: 'request',
            authToken: metadata.authToken,
            method,
            params
          })
        ).toMatchObject({
          ok: false,
          error: { message: 'The server could not read its saved pairings.' }
        })
      }
    } finally {
      await server.stop()
      await retireCheckpointThread()
      closeRuntimeOrchestrationDb(runtime)
      await closeOrchestrationReader()
      rmSync(userDataPath, { recursive: true, force: true })
    }
  })

  it('allows only the owner to list safe metadata and revoke a client and the links it minted', async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), 'orca-offer-creator-revoke-'))
    const runtime = new OrcaRuntimeService()
    const server = new OrcaRuntimeRpcServer({
      runtime,
      userDataPath,
      enableWebSocket: true,
      wsPort: 0
    })
    await server.start()
    const connections: RemoteRuntimeSharedControlConnection[] = []
    const offerCanFinish = Promise.withResolvers<void>()
    try {
      const offer = (args: { name: string; createdByDeviceId?: string }) => {
        const made = server.createPairingOffer({ address: '127.0.0.1', scope: 'runtime', ...args })
        if (!made.available) {
          throw new Error('WebSocket pairing unavailable')
        }
        const parsed = parsePairingCode(made.pairingUrl)!
        return { deviceId: made.deviceId, token: parsed.deviceToken, parsed }
      }
      const registry = server.getDeviceRegistry()!
      const teammate = offer({ name: 'Teammate' })
      const client = new RemoteRuntimeSharedControlConnection(
        pairedRuntimeConnectionFromOffer(teammate.parsed)
      )
      connections.push(client)
      expect(await client.request('pairing.listDevices', null, 5000)).toMatchObject({
        ok: false,
        error: { code: 'forbidden' }
      })
      const minted = offer({ name: 'Minted', createdByDeviceId: teammate.deviceId })
      registry.updateLastSeen(minted.deviceId)
      const unscanned = offer({ name: 'Unscanned', createdByDeviceId: teammate.deviceId })
      const descendantOffer = offer({ name: 'Grandchild', createdByDeviceId: minted.deviceId })
      const owners = offer({ name: 'Owner' })

      // The owner's request never reuses a link the teammate minted.
      expect(unscanned.deviceId).not.toBe(owners.deviceId)
      const metadata = readRuntimeMetadata(userDataPath)!
      const ownerRequest = (method: string, params?: unknown, authToken = metadata.authToken) =>
        sendRequest(metadata.transports[0]!.endpoint, { id: 'request', method, params, authToken })
      const target = { deviceId: teammate.deviceId }
      expect(await client.request('pairing.revokeDevice', target, 5000)).toMatchObject({
        ok: false,
        error: { code: 'forbidden' }
      })
      expect(await ownerRequest('pairing.listDevices', undefined, teammate.token)).toMatchObject({
        ok: false,
        error: { code: 'unauthorized' }
      })
      const list = await ownerRequest('pairing.listDevices')
      const { pairedAt, lastSeenAt } = registry.getDevice(teammate.deviceId)!
      expect(list).toMatchObject({ ok: true, result: { devices: expect.any(Array) } })
      expect(list.result).toEqual({
        devices: expect.arrayContaining([
          { ...target, name: 'Teammate', scope: 'runtime', pairedAt, lastSeenAt }
        ])
      })
      for (const device of [teammate, minted, unscanned, owners]) {
        expect(JSON.stringify(list)).not.toContain(device.token)
      }

      const offerStarted = Promise.withResolvers<void>()
      const exposure = vi.spyOn(server, 'ensureNetworkExposure').mockImplementation(async () => {
        offerStarted.resolve()
        await offerCanFinish.promise
      })
      const terminalHandle = 'pairing-revoke-test-terminal'
      runWithActiveRpcCaller({ kind: 'paired-device', deviceId: minted.deviceId }, () =>
        noteCallerOpenedTerminal(terminalHandle)
      )
      const lateOffer = ownerRequest('pairing.createOffer', {
        scope: 'runtime',
        address: '127.0.0.1',
        callerTerminalHandle: terminalHandle
      })
      await offerStarted.promise
      expect(await ownerRequest('pairing.revokeDevice', target)).toMatchObject({
        ok: true,
        result: { status: 'revoked' }
      })
      expect(await ownerRequest('pairing.revokeDevice', target)).toMatchObject({
        ok: true,
        result: { status: 'not_found' }
      })
      offerCanFinish.resolve()
      expect(await lateOffer).toMatchObject({
        ok: true,
        result: { available: false, reason: 'revoked' }
      })
      exposure.mockRestore()

      expect(registry.validateToken(teammate.token)).toBeNull()
      expect(registry.validateToken(minted.token)).toBeNull()
      expect(registry.validateToken(unscanned.token)).toBeNull()
      const reloaded = new DeviceRegistry(userDataPath)
      expect(reloaded.validateToken(descendantOffer.token)).toBeNull()
      expect(reloaded.listDevices().map((device) => device.deviceId)).toEqual([owners.deviceId])
      expect(reloaded.validateToken(owners.token)?.deviceId).toBe(owners.deviceId)
    } finally {
      offerCanFinish.resolve()
      for (const connection of connections) {
        connection.close()
      }
      await server.stop()
      await retireCheckpointThread()
      closeRuntimeOrchestrationDb(runtime)
      await closeOrchestrationReader()
      rmSync(userDataPath, { recursive: true, force: true })
    }
  })
})
