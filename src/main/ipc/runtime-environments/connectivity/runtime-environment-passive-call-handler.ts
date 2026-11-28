import { relayedWslHostCall } from '../relayed-wsl/relayed-wsl-host-calls'
import { ipcMain } from 'electron'
import { resolveEnvironment } from '../../../../shared/remote-runtime/host-store/runtime-environment-store'
import type { RuntimeRpcResponse } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import { answerSharedHostFirst } from '../requests/runtime-environment-shared-hosts'
import {
  prepareSharedHostOutboundParams,
  scopeSharedHostWindowResponse
} from '../shared-host-folder-scope'
import {
  callFromWindow,
  type RecordRuntimeEnvironmentAnswer,
  type WindowCallArgs
} from './runtime-environment-window-call'
import {
  answerTeammateViewCall,
  isHostWindowDocument
} from '../teammate-view/teammate-view-channel'
import { isTeammateViewSelector } from '../../../bots/team-share/teammate-view-caller'
import { manuallyDisconnectedResponse } from '../requests/runtime-environment-call-failure'
import { isRuntimeEnvironmentManuallyDisconnected } from './runtime-environment-manual-disconnect'
import type { RemoteServerPolicySettingsReader } from '../../../updater/releases/remote-server-release-policy'

export function registerPassiveCallHandler(
  getUserDataPath: () => string,
  readDesktopConnectorAccount: () => string | null,
  recordAnswer?: RecordRuntimeEnvironmentAnswer,
  settingsReader?: RemoteServerPolicySettingsReader
): void {
  ipcMain.handle(
    'runtimeEnvironments:call',
    async (event, args: WindowCallArgs): Promise<RuntimeRpcResponse<unknown>> => {
      if (isTeammateViewSelector(args.selector)) {
        return answerTeammateViewCall(args, isHostWindowDocument(event))
      }
      const relayed = relayedWslHostCall(getUserDataPath(), args)
      if (relayed) {
        return relayed
      }
      // Un-scope before answerSharedHostFirst and main-side observers so held sends and records stay raw.
      const rawParams = prepareSharedHostOutboundParams(args.selector, args.method, args.params)
      // A shared agent's share answers first, before its host is resolved (an ended one isn't).
      const response = await answerSharedHostFirst(
        args.selector,
        args.method,
        rawParams,
        async (method, params) => {
          const environment = await resolveEnvironment(getUserDataPath(), args.selector)
          if (isRuntimeEnvironmentManuallyDisconnected(environment.id)) {
            return manuallyDisconnectedResponse(environment)
          }
          return callFromWindow(
            getUserDataPath,
            recordAnswer,
            { ...args, method, params },
            settingsReader,
            readDesktopConnectorAccount
          )
        }
      )
      return scopeSharedHostWindowResponse(args.selector, args.method, response)
    }
  )
}
