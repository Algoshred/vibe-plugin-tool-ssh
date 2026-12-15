/**
 * SSH server host key verification (BOFF-17637).
 *
 * Enforces host key pinning or `~/.ssh/known_hosts` verification on every
 * `ssh2` connection path (execute, test, port-forward, remote-terminal,
 * remote-agent-install, ssh-config-scan).
 *
 * Policy:
 *   1. If `hostKeyFingerprint` is pinned on the connection, the presented
 *      server key MUST match that SHA-256 fingerprint (`SHA256:<base64>`,
 *      bare `<base64>`, or 64-char hex). Mismatches fail closed.
 *   2. Otherwise, check the OpenSSH `known_hosts` file (plain hostnames,
 *      `[host]:port`, comma-separated patterns, and `|1|<salt>|<hash>` HMAC-SHA1
 *      hashed entries).
 *      - Any matching `@revoked` key is rejected immediately.
 *      - If entries exist for `(host, port)`, the presented key MUST match one
 *        of them; a changed key is rejected.
 *      - If no entry exists for `(host, port)` (unknown first-use host), the
 *        verifier fails closed unless `approveFirstUse` is explicitly `true`,
 *        in which case the key is appended to `known_hosts` (mode 0o600).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { expandPath } from "./expand-path.js";

export interface HostVerifierOptions {
  host: string;
  port: number;
  /** Optional pinned SHA-256 fingerprint (e.g. `SHA256:...` or hex). */
  hostKeyFingerprint?: string;
  /** Override path to known_hosts (defaults to VIBE_SSH_KNOWN_HOSTS or ~/.ssh/known_hosts). */
  knownHostsPath?: string;
  /**
   * Deliberate first-use approval. False by default (unknown hosts fail closed).
   * Even when true, a changed or revoked host key is ALWAYS rejected.
   */
  approveFirstUse?: boolean;
}

export interface KnownHostsEntry {
  marker?: "@revoked" | "@cert-authority";
  patterns: string[];
  keyType: string;
  keyData: Buffer;
}

export function resolveKnownHostsPath(override?: string): string {
  const raw =
    override ||
    process.env.VIBE_SSH_KNOWN_HOSTS ||
    join(homedir(), ".ssh", "known_hosts");
  return expandPath(raw);
}

/** Format a raw SSH public key wire buffer as OpenSSH `SHA256:<base64>`. */
export function computeHostKeySha256(key: Buffer): {
  openssh: string;
  base64: string;
  hex: string;
} {
  const digest = createHash("sha256").update(key).digest();
  const base64 = digest.toString("base64").replace(/=+$/, "");
  return {
    openssh: `SHA256:${base64}`,
    base64,
    hex: digest.toString("hex"),
  };
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function safeEqualBuffers(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function matchesPinnedFingerprint(key: Buffer, pinned: string): boolean {
  const trimmed = pinned.trim();
  if (!trimmed) return false;
  const fp = computeHostKeySha256(key);
  if (trimmed.toUpperCase().startsWith("SHA256:")) {
    const expectedB64 = trimmed.slice(7).replace(/=+$/, "");
    return safeEqualStrings(fp.base64, expectedB64);
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return safeEqualStrings(fp.hex, trimmed.toLowerCase());
  }
  const normalizedB64 = trimmed.replace(/=+$/, "");
  return safeEqualStrings(fp.base64, normalizedB64);
}

/** Build the OpenSSH host token used in known_hosts (`host` for 22, `[host]:port` otherwise). */
export function formatKnownHostsTarget(host: string, port: number): string {
  const normalizedHost = host.trim().toLowerCase();
  return port === 22 ? normalizedHost : `[${normalizedHost}]:${port}`;
}

function matchesHashedHost(pattern: string, target: string): boolean {
  // OpenSSH hashed host format: |1|<base64-salt>|<base64-hmac-sha1>
  if (!pattern.startsWith("|1|")) return false;
  const parts = pattern.split("|");
  if (parts.length !== 4) return false;
  const saltB64 = parts[2];
  const hashB64 = parts[3];
  if (!saltB64 || !hashB64) return false;
  try {
    const salt = Buffer.from(saltB64, "base64");
    const expected = Buffer.from(hashB64, "base64");
    const actual = createHmac("sha1", salt).update(target).digest();
    return safeEqualBuffers(actual, expected);
  } catch {
    return false;
  }
}

function matchesHostPattern(pattern: string, target: string): boolean {
  if (!pattern || pattern.startsWith("!")) return false;
  if (pattern.startsWith("|1|")) {
    return matchesHashedHost(pattern, target);
  }
  return pattern.toLowerCase() === target;
}

function entryMatchesTarget(patterns: string[], target: string): boolean {
  let matched = false;
  for (const p of patterns) {
    if (p.startsWith("!")) {
      if (matchesHostPattern(p.slice(1), target)) return false;
    } else if (matchesHostPattern(p, target)) {
      matched = true;
    }
  }
  return matched;
}

export function parseKnownHosts(content: string): KnownHostsEntry[] {
  const entries: KnownHostsEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const tokens = line.split(/\s+/);
    let idx = 0;
    let marker: KnownHostsEntry["marker"];
    if (tokens[0] === "@revoked" || tokens[0] === "@cert-authority") {
      marker = tokens[0];
      idx = 1;
    }
    const hostField = tokens[idx];
    const keyType = tokens[idx + 1];
    const keyB64 = tokens[idx + 2];
    if (!hostField || !keyType || !keyB64) continue;

    const keyData = Buffer.from(keyB64, "base64");
    if (keyData.length === 0) continue;

    entries.push({
      marker,
      patterns: hostField.split(",").filter(Boolean),
      keyType,
      keyData,
    });
  }
  return entries;
}

function extractKeyTypeFromWireBuffer(key: Buffer): string {
  if (key.length < 4) return "ssh-unknown";
  const len = key.readUInt32BE(0);
  if (len <= 0 || 4 + len > key.length) return "ssh-unknown";
  const name = key.subarray(4, 4 + len).toString("ascii");
  return /^[a-z0-9@._-]+$/i.test(name) ? name : "ssh-unknown";
}

function appendKnownHostEntry(
  knownHostsPath: string,
  target: string,
  key: Buffer,
): void {
  const dir = dirname(knownHostsPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyType = extractKeyTypeFromWireBuffer(key);
  const line = `${target} ${keyType} ${key.toString("base64")}\n`;
  appendFileSync(knownHostsPath, line, { encoding: "utf-8", mode: 0o600 });
}

/**
 * Create an `ssh2` `hostVerifier` callback enforcing pinned fingerprints
 * or `known_hosts` verification. Fails closed for unknown or changed keys.
 */
export function createHostVerifier(
  options: HostVerifierOptions,
): (key: Buffer) => boolean {
  const target = formatKnownHostsTarget(options.host, options.port);
  const knownHostsPath = resolveKnownHostsPath(options.knownHostsPath);

  return (keyInput: Buffer | string): boolean => {
    const key = Buffer.isBuffer(keyInput)
      ? keyInput
      : Buffer.from(keyInput, "hex");
    if (key.length === 0) return false;

    // 1. Pinned fingerprint takes precedence and must match exactly.
    if (options.hostKeyFingerprint) {
      return matchesPinnedFingerprint(key, options.hostKeyFingerprint);
    }

    // 2. Read known_hosts and evaluate matching entries for (host, port).
    let entries: KnownHostsEntry[] = [];
    if (existsSync(knownHostsPath)) {
      try {
        entries = parseKnownHosts(readFileSync(knownHostsPath, "utf-8"));
      } catch {
        // Unreadable known_hosts must fail closed.
        return false;
      }
    }

    const matchingEntries = entries.filter((e) =>
      entryMatchesTarget(e.patterns, target),
    );

    // Reject revoked keys immediately.
    for (const entry of matchingEntries) {
      if (entry.marker === "@revoked" && safeEqualBuffers(entry.keyData, key)) {
        return false;
      }
    }

    const trustedEntries = matchingEntries.filter(
      (e) => e.marker === undefined,
    );

    if (trustedEntries.length > 0) {
      return trustedEntries.some((entry) =>
        safeEqualBuffers(entry.keyData, key),
      );
    }

    // Unknown host (first use): require deliberate opt-in approval.
    if (options.approveFirstUse === true) {
      try {
        appendKnownHostEntry(knownHostsPath, target, key);
        return true;
      } catch {
        return false;
      }
    }

    return false;
  };
}
