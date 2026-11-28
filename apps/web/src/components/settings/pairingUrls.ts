import { buildHostedPairingUrl } from "../../hostedPairing";
import { isForkAccountAndConnectHidden } from "@t3tools/shared/forkFeatures";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

export function resolveHostedPairingUrl(endpointUrl: string, credential: string): string | null {
  // Fork: pairing links go straight to this machine, never through the hosted web app.
  if (isForkAccountAndConnectHidden()) return null;
  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
  });
}
