// Server-mode save flow for the Add-server dialog, extracted from AddRemoteHostDialogSurface so
// the component stays within the file-size lint budget.
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import {
  translateHostAccessLinkError,
  translateRemotePairingFailureDescription
} from '@/lib/remote-pairing/remote-pairing-copy'
import { remoteServerPairingFailureMessage } from '@/lib/remote-pairing/remote-server-pairing-error-copy'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import type { ParseHostAccessLinkResult } from '../../../../../../shared/remote-runtime/pairing/remote-pairing-address'
import type { VerifyAndAddRuntimeEnvironmentResult } from '../../../../../../shared/remote-runtime/pairing/remote-pairing-verification'
import type { PublicKnownRuntimeEnvironment } from '../../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { EffectiveServerEndpoint } from './add-remote-host-server-open-access'

export async function saveRemoteServerFromForm({
  name,
  pairingCode,
  parsedServerLink,
  serverAddress,
  serverAccessKey,
  allowLoopback,
  serverAddressError,
  effectiveEndpoint,
  runtimeEnvironments,
  afterSave
}: {
  name: string
  pairingCode: string
  parsedServerLink: ParseHostAccessLinkResult
  serverAddress: string
  serverAccessKey: string
  allowLoopback: boolean
  serverAddressError: boolean
  effectiveEndpoint: EffectiveServerEndpoint | null
  runtimeEnvironments: {
    verifyAndAddFromPairingCode: (args: {
      name: string
      pairingCode: string
      allowLoopback?: boolean
      endpointOverride?: string
      deviceTokenOverride?: string
    }) => Promise<VerifyAndAddRuntimeEnvironmentResult>
    list: () => Promise<PublicKnownRuntimeEnvironment[]>
  }
  afterSave: (environments: PublicKnownRuntimeEnvironment[]) => Promise<void>
}): Promise<'saved' | 'failed'> {
  const trimmedName = name.trim()
  const trimmedPairingCode = pairingCode.trim()
  // Why the relaxed check: an empty link with an address is the connect-by-IP mode; the main
  // process builds the open-access offer there, so only "no link and no address" is unusable.
  if (!trimmedName || (trimmedPairingCode === '' && serverAddress === '')) {
    toast.error(
      translate(
        'auto.components.sidebar.AddRemoteHostDialog.serverFieldsRequired',
        'Server name and pairing code are required.'
      )
    )
    return 'failed'
  }
  if (trimmedPairingCode !== '' && !parsedServerLink.ok) {
    toast.error(translateHostAccessLinkError(parsedServerLink.kind))
    return 'failed'
  }
  if (serverAddressError) {
    toast.error(
      translate(
        'auto.components.sidebar.AddRemoteHostDialog.addressError',
        'Enter an address like 192.168.250.29:6768 or ws://192.168.250.29:6768.'
      )
    )
    return 'failed'
  }
  if (effectiveEndpoint?.endpointKind === 'loopback' && !allowLoopback) {
    toast.error(
      translate(
        'auto.components.sidebar.AddRemoteHostDialog.loopbackBlocked',
        'Enable the SSH tunnel override or create a new link using the other host’s Tailscale or LAN address.'
      )
    )
    return 'failed'
  }

  try {
    const result = await runtimeEnvironments.verifyAndAddFromPairingCode({
      name: trimmedName,
      pairingCode: trimmedPairingCode,
      allowLoopback,
      ...(serverAddress !== '' ? { endpointOverride: serverAddress } : {}),
      ...(serverAccessKey !== '' ? { deviceTokenOverride: serverAccessKey } : {})
    })
    if (!result.ok) {
      toast.error(
        result.kind === 'environment-save-failed'
          ? remoteServerPairingFailureMessage(result)
          : translateRemotePairingFailureDescription(
              result.kind,
              effectiveEndpoint?.displayEndpoint ?? ''
            )
      )
      return 'failed'
    }
    const environments = await runtimeEnvironments.list()
    await afterSave(environments)
    toast.success(
      result.updatedExisting
        ? translate(
            'auto.components.sidebar.AddRemoteHostDialog.serverAlreadyPaired',
            'This server is already paired as {{value0}}; updated its connection.',
            { value0: result.environment.name }
          )
        : translate(
            'auto.components.sidebar.AddRemoteHostDialog.serverSaved',
            'Remote server added.'
          )
    )
    return 'saved'
  } catch (error) {
    toast.error(
      readIpcErrorDetail(error) ??
        translate(
          'auto.components.sidebar.AddRemoteHostDialog.serverSaveFailed',
          'Failed to add remote server.'
        )
    )
    return 'failed'
  }
}
