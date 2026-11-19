// The phone's relay streams: the shared stream core, plus the terminal and screencast frames that
// arrive as binary and are routed by the stream ids their opener replies name.
import { decodeBrowserScreencastFrame } from '../../browser/screencast/browser-screencast-protocol'
import {
  handleTerminalBinaryFrame,
  type TerminalSnapshotState
} from '../rpc/rpc-client-terminal-binary-frame'
import { TerminalUnreadableFrameResets } from '../rpc/terminal-unreadable-frame-resets'
import {
  buildTerminalUnsubscribeParams,
  updateGatewayBridgeTerminalViewport,
  updateTerminalSubscriptionViewport
} from '../rpc/rpc-client-terminal-subscription'
import { RelayRpcStreams } from '../../../../src/shared/remote-runtime/relay/client/relay-rpc-streams'
import {
  GATEWAY_BRIDGE_UNSUBSCRIBE_METHOD,
  isGatewayBridgeStream,
  terminalVehicleKind,
  TerminalVehicleArbiter,
  unwrapGatewayBridgeEvent
} from '../gateway-subscribe-envelope'
import type { RpcClient } from '../rpc/rpc-client-contract'
import type { RpcEnvelopeFields, RpcRequestFrame } from '../rpc/rpc-envelope-fields'
import type { RpcResponse } from '../rpc/rpc-wire-types'

type BinaryFrameListener = Parameters<RpcClient['subscribe']>[3] extends
  | { onBinaryFrame?: infer Listener }
  | undefined
  ? Listener
  : never

type StreamManagerOptions = {
  nextId: () => string
  sendFrame: (frame: RpcRequestFrame) => boolean
  waitForConnected: () => Promise<void>
}

export class MobileRelayRpcStreams {
  private readonly core: RelayRpcStreams<RpcEnvelopeFields>
  private readonly binaryListeners = new Map<string, BinaryFrameListener>()
  private readonly terminalStreamIds = new Map<string, Set<number>>()
  private readonly terminalListeners = new Map<number, (result: unknown) => void>()
  private readonly terminalSnapshots = new Map<number, TerminalSnapshotState>()
  private readonly unreadableTerminalFrames = new TerminalUnreadableFrameResets()
  private readonly terminalVehicles = new TerminalVehicleArbiter()
  private readonly liveListeners = new Map<string, (result: unknown) => void>()
  private readonly evicted = new Set<string>()
  private activeBrowserStreamId: string | null = null

  constructor(options: StreamManagerOptions) {
    this.core = new RelayRpcStreams<RpcEnvelopeFields>({
      ...options,
      requestBoundUnsubscribe: (method, params) => {
        if (method === 'terminal.subscribe') {
          const unsubscribeParams = buildTerminalUnsubscribeParams(params)
          return unsubscribeParams
            ? { method: 'terminal.unsubscribe', params: unsubscribeParams }
            : null
        }
        if (isGatewayBridgeStream(method)) {
          // The shared socket cannot close its way out of a bridge; the gateway
          // releases it by the request id that opened it — which the core
          // appends to these params. An old gateway answers method_not_found,
          // which the stream drops like any lost reply.
          return { method: GATEWAY_BRIDGE_UNSUBSCRIBE_METHOD, params: {} }
        }
        return null
      },
      onOpenerResult: (id, stream, { streamId }) => {
        if (typeof streamId === 'number' && stream.listener) {
          const ids = this.terminalStreamIds.get(id) ?? new Set<number>()
          ids.add(streamId)
          this.terminalStreamIds.set(id, ids)
          this.terminalListeners.set(streamId, stream.listener)
        }
        if (stream.method === 'browser.screencast') {
          this.activeBrowserStreamId = id
        }
      },
      onRemoved: (id) => {
        for (const streamId of this.terminalStreamIds.get(id) ?? []) {
          this.terminalListeners.delete(streamId)
          this.terminalSnapshots.delete(streamId)
          this.unreadableTerminalFrames.forget(streamId)
        }
        this.terminalStreamIds.delete(id)
        this.binaryListeners.delete(id)
        this.liveListeners.delete(id)
        this.terminalVehicles.forget(id)
        if (this.activeBrowserStreamId === id) {
          this.activeBrowserStreamId = null
        }
      }
    })
  }

  subscribe(
    method: string,
    params: unknown,
    listener: (result: unknown) => void,
    subscribeOptions?: Parameters<RpcClient['subscribe']>[3]
  ): () => void {
    // The bridge re-emits upstream events as `{type:'response', response}` /
    // `{type:'end'}` / `{type:'error'}` envelopes; the session layer expects
    // the inner event directly, so bridge streams unwrap before the listener.
    const bridge = isGatewayBridgeStream(method)
    let id = ''
    const handleEvent = (result: unknown): void => {
      if (this.evicted.has(id)) {
        // Evicted by the vehicle arbiter: the core may still route late
        // replies to it; the session layer already saw the `end`.
        return
      }
      if (!bridge) {
        listener(result)
        return
      }
      const unwrapped = unwrapGatewayBridgeEvent(result)
      if (unwrapped.kind === 'keepalive') {
        return
      }
      if (unwrapped.kind === 'error') {
        listener({ type: 'error', message: unwrapped.message })
        return
      }
      const event = unwrapped.result
      if (event && typeof event === 'object') {
        const metadata = event as { streamId?: unknown }
        if (typeof metadata.streamId === 'number') {
          // The bridge's binary frames carry the remote host's streamId; the
          // core's opener hook never sees it inside the envelope, so the
          // binary routing registration happens here instead.
          const ids = this.terminalStreamIds.get(id) ?? new Set<number>()
          ids.add(metadata.streamId)
          this.terminalStreamIds.set(id, ids)
          this.terminalListeners.set(metadata.streamId, listener)
        }
      }
      listener(event)
    }
    const core = this.core.subscribe(method, params, handleEvent, subscribeOptions?.envelope)
    id = core.id
    this.liveListeners.set(id, listener)
    const vehicle = terminalVehicleKind(method, params)
    if (vehicle) {
      for (const evicted of this.terminalVehicles.claim(vehicle, id)) {
        this.evictTerminalVehicle(evicted)
      }
    }
    if (subscribeOptions?.onBinaryFrame) {
      this.binaryListeners.set(id, subscribeOptions.onBinaryFrame)
    }
    return () => {
      this.terminalVehicles.forget(id)
      this.liveListeners.delete(id)
      if (this.evicted.delete(id)) {
        // The arbiter already ended this stream like a host-ended one; the
        // host replaced its registration itself, so no release is sent.
        return
      }
      core.release()
    }
  }

  updateTerminalViewport(terminal: string, viewport: { cols: number; rows: number }): void {
    updateTerminalSubscriptionViewport(this.core.values(), terminal, viewport)
    updateGatewayBridgeTerminalViewport(this.core.values(), terminal, viewport)
  }

  handleResponse(response: RpcResponse): boolean {
    return this.core.handleResponse(response)
  }

  handleBinary(bytes: Uint8Array): void {
    const browserFrame = decodeBrowserScreencastFrame(bytes)
    const browserListener =
      this.activeBrowserStreamId === null
        ? undefined
        : this.binaryListeners.get(this.activeBrowserStreamId)
    if (browserFrame && browserListener) {
      browserListener(browserFrame)
      return
    }
    handleTerminalBinaryFrame(bytes, {
      terminalSnapshots: this.terminalSnapshots,
      unreadableFrames: this.unreadableTerminalFrames,
      getListener: (streamId) => this.terminalListeners.get(streamId)
    })
  }

  clear(): void {
    this.core.clear()
    this.evicted.clear()
    this.unreadableTerminalFrames.clear()
  }

  /** The arbiter replaced this stream's binary vehicle: end it like a host-ended
   *  stream so the session layer's `end` path (unsubscribe + inventory recovery)
   *  runs and the screen can re-subscribe when it regains focus. */
  private evictTerminalVehicle(id: string): void {
    const listener = this.liveListeners.get(id)
    if (!listener) {
      return
    }
    this.liveListeners.delete(id)
    this.terminalVehicles.forget(id)
    this.evicted.add(id)
    // A retired vehicle stops taking binary frames immediately, like the
    // host-ended path's removal-first ordering.
    for (const streamId of this.terminalStreamIds.get(id) ?? []) {
      this.terminalListeners.delete(streamId)
      this.terminalSnapshots.delete(streamId)
      this.unreadableTerminalFrames.forget(streamId)
    }
    this.terminalStreamIds.delete(id)
    listener({ type: 'end' })
  }
}
