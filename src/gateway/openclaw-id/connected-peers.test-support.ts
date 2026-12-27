import { onTestFinished, vi } from "vitest";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { checkGatewayWsBrowserOrigin } from "../origin-check.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { disconnectDisallowedGatewayPolicyClients } from "../server/ws-origin-policy.js";
import type { createOpenClawIdAuthority } from "./authority.js";
import { clawOriginOfRecord, setOpenClawIdClawOriginResolver } from "./claw-origin.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  setOpenClawIdTunnelPrincipalLookup,
} from "./tunnel-principal.js";

/** Browsers connected at the claw's address, rechecked on every membership change as the Gateway does. */
export function connectPeers(
  authority: ReturnType<typeof createOpenClawIdAuthority>,
  peerKeys: Record<string, string>,
) {
  const origin = clawOriginOfRecord(authority.current())!;
  const browserOrigin = {
    origin,
    requestHost: "localhost",
    isLocalClient: false,
    openclawIdTunnel: true as const,
  };
  setOpenClawIdTunnelPrincipalLookup(authority.currentV2Peer);
  setOpenClawIdClawOriginResolver(() => clawOriginOfRecord(authority.current()));
  const connections = Object.entries(peerKeys).map(([name, peerKey]) => {
    const principal = authority.currentV2Peer(peerKey)!;
    return {
      name,
      principal,
      client: {
        browserOrigin,
        connect: gatewayConnect([]),
        internal: { openclawIdPrincipal: principal },
        authPolicy: captureGatewayAuthPolicy({}, { role: "operator", browserOrigin }),
        socket: { close: vi.fn() },
      },
    };
  });
  const stop = authority.onPeopleChanged(() =>
    disconnectDisallowedGatewayPolicyClients(
      connections.map(({ client }) => client),
      {},
    ),
  );
  onTestFinished(() => {
    stop();
    setOpenClawIdTunnelPrincipalLookup(undefined);
    setOpenClawIdClawOriginResolver(undefined);
  });
  return {
    /** Connections that are still open and still have access. */
    connected: () =>
      connections
        .filter(
          ({ client, principal }) =>
            client.socket.close.mock.calls.length === 0 &&
            isOpenClawIdTunnelPrincipalCurrent(principal),
        )
        .map(({ name }) => name),
    canReconnect: (name: string) =>
      checkGatewayWsBrowserOrigin(browserOrigin, {}).ok &&
      authority.currentV2Peer(peerKeys[name]!) !== undefined,
  };
}
