// Pure derivation for the Add-server form's open-access overrides, extracted from
// AddRemoteHostDialogSurface so the component stays within the file-size lint budget.
import {
  applyDeviceTokenOverride,
  applyEndpointOverride,
  normalizeOpenAccessEndpoint
} from '../../../../../../shared/remote-runtime/open-access/open-access-link'
import type {
  ParseHostAccessLinkResult,
  RemotePairingEndpointKind
} from '../../../../../../shared/remote-runtime/pairing/remote-pairing-address'

/** The endpoint the overrides leave in effect, so the preview shows what will actually be dialed. */
export type EffectiveServerEndpoint = {
  displayEndpoint: string
  endpointKind: RemotePairingEndpointKind
}

export type ServerOpenAccessDerivation = {
  /** Empty link plus an address: dial the host by IP with the default access key. */
  openAccessMode: boolean
  /** The address is invalid — either as a standalone destination or as a link override. */
  serverAddressError: boolean
  effectiveEndpoint: EffectiveServerEndpoint | null
  /** Whether the form may submit, ignoring the name field (the caller adds that). */
  canSubmit: boolean
}

/**
 * Why the same rule as main: the override wins over the link's endpoint for the preview and the
 * loopback check; with no link at all, the address itself is the destination.
 * Why the relaxed submit check: an empty link with an address is the connect-by-IP mode; only
 * "no link and no address" is unusable.
 */
export function deriveServerOpenAccess({
  parsedServerLink,
  hasServerLink,
  trimmedServerAddress,
  trimmedServerAccessKey,
  allowLoopback
}: {
  parsedServerLink: ParseHostAccessLinkResult
  hasServerLink: boolean
  trimmedServerAddress: string
  trimmedServerAccessKey: string
  allowLoopback: boolean
}): ServerOpenAccessDerivation {
  const openAccessMode = !hasServerLink && trimmedServerAddress !== ''
  const openAccessEndpoint = openAccessMode
    ? normalizeOpenAccessEndpoint(trimmedServerAddress)
    : null
  const serverAddressError =
    trimmedServerAddress !== '' &&
    (openAccessMode
      ? !openAccessEndpoint?.ok
      : parsedServerLink.ok &&
        !applyEndpointOverride(parsedServerLink.value, trimmedServerAddress).ok)
  let effectiveEndpoint: EffectiveServerEndpoint | null = null
  if (openAccessMode) {
    effectiveEndpoint = openAccessEndpoint?.ok
      ? {
          displayEndpoint: openAccessEndpoint.value.displayEndpoint,
          endpointKind: openAccessEndpoint.value.endpointKind
        }
      : null
  } else if (parsedServerLink.ok && !serverAddressError) {
    const overridden = applyEndpointOverride(
      applyDeviceTokenOverride(parsedServerLink.value, trimmedServerAccessKey),
      trimmedServerAddress
    )
    effectiveEndpoint = overridden.ok
      ? {
          displayEndpoint: overridden.value.displayEndpoint,
          endpointKind: overridden.value.endpointKind
        }
      : null
  }
  const canSubmit =
    !serverAddressError &&
    (openAccessMode
      ? openAccessEndpoint?.ok === true
      : parsedServerLink.ok &&
        (effectiveEndpoint?.endpointKind !== 'loopback' || allowLoopback))
  return { openAccessMode, serverAddressError, effectiveEndpoint, canSubmit }
}
