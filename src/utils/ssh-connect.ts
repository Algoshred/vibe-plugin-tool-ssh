/**
 * Shared ssh2 connection config builder.
 *
 * Ensures EVERY ssh2 Client.connect() call across execute, test, port-forward,
 * remote-terminal, remote-agent-install, and ssh-config-scan applies the same
 * host key verification policy (BOFF-17637).
 */
import type { ConnectConfig } from "ssh2";

import type { SSHConnection } from "../types.js";
import { expandPath } from "./expand-path.js";
import {
  createHostVerifier,
  type HostVerifierOptions,
} from "./host-verifier.js";

export async function buildVerifiedConnectConfig(
  conn: SSHConnection,
  extra?: Partial<
    Omit<HostVerifierOptions, "host" | "port" | "hostKeyFingerprint">
  >,
): Promise<ConnectConfig> {
  const cfg: ConnectConfig = {
    host: conn.host,
    port: conn.port,
    username: conn.username,
    hostVerifier: createHostVerifier({
      host: conn.host,
      port: conn.port,
      hostKeyFingerprint: conn.hostKeyFingerprint,
      knownHostsPath: extra?.knownHostsPath,
      approveFirstUse: extra?.approveFirstUse,
    }),
  };

  if (conn.privateKeyPath) {
    const file = Bun.file(expandPath(conn.privateKeyPath));
    cfg.privateKey = Buffer.from(await file.arrayBuffer());
  } else if (conn.password) {
    cfg.password = conn.password;
  }

  return cfg;
}
