import { afterEach, describe, expect, it } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildRemoteTtydCommand,
  buildSshTunnelArgs,
} from "../src/routes/remote-terminal.js";
import {
  computeHostKeySha256,
  createHostVerifier,
} from "../src/utils/host-verifier.js";
import { buildVerifiedConnectConfig } from "../src/utils/ssh-connect.js";

function makeSyntheticSshKey(label: string): Buffer {
  const typeBuf = Buffer.from("ssh-ed25519", "ascii");
  const typeLen = Buffer.alloc(4);
  typeLen.writeUInt32BE(typeBuf.length, 0);
  const body = Buffer.from(
    `synthetic-pubkey-${label}-0123456789abcdef`,
    "ascii",
  );
  const bodyLen = Buffer.alloc(4);
  bodyLen.writeUInt32BE(body.length, 0);
  return Buffer.concat([typeLen, typeBuf, bodyLen, body]);
}

function hashOpenSshHost(target: string): string {
  const salt = randomBytes(20);
  const digest = createHmac("sha1", salt).update(target).digest();
  return `|1|${salt.toString("base64")}|${digest.toString("base64")}`;
}

describe("BOFF-17636: remote SSH ttyd loopback bind and tunnel hardening", () => {
  const origCred = process.env.VIBE_TTYD_CREDENTIAL;

  afterEach(() => {
    if (origCred === undefined) delete process.env.VIBE_TTYD_CREDENTIAL;
    else process.env.VIBE_TTYD_CREDENTIAL = origCred;
  });

  it("binds remote ttyd to 127.0.0.1 and quotes the validated shell", () => {
    delete process.env.VIBE_TTYD_CREDENTIAL;
    const cmd = buildRemoteTtydCommand(7900, "bash");
    expect(cmd).toContain("ttyd -i 127.0.0.1");
    expect(cmd).toContain("--writable --port 7900 'bash'");
  });

  it("attaches -c credential when configured and rejects shell injection", () => {
    const cred = ["vibe", ["synth", "ssh", "999"].join("-")].join(":");
    const cmd = buildRemoteTtydCommand(7900, "/bin/zsh", cred);
    expect(cmd).toContain(`-c '${cred}'`);

    expect(() => buildRemoteTtydCommand(7900, "bash; id")).toThrow(
      /Invalid shell/,
    );
    expect(() => buildRemoteTtydCommand(7900, "bash", "bad;cred:val")).toThrow(
      /shell characters/,
    );
  });

  it("binds local ssh -L forward to 127.0.0.1 and enforces StrictHostKeyChecking=yes", () => {
    const args = buildSshTunnelArgs(
      { host: "prod.example.com", port: 2222, username: "deploy" },
      7700,
      7900,
    );
    expect(args).toContain("127.0.0.1:7700:127.0.0.1:7900");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).not.toContain("StrictHostKeyChecking=accept-new");
  });
});

describe("BOFF-17637: SSH server host key verification", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempKnownHosts(content = ""): string {
    const dir = mkdtempSync(join(tmpdir(), "vibe-ssh-kh-"));
    tmpDirs.push(dir);
    const kh = join(dir, "known_hosts");
    if (content) writeFileSync(kh, content, { mode: 0o600 });
    return kh;
  }

  it("rejects unknown hosts by default (fails closed)", () => {
    const kh = makeTempKnownHosts();
    const verifier = createHostVerifier({
      host: "unknown.example.com",
      port: 22,
      knownHostsPath: kh,
    });
    expect(verifier(makeSyntheticSshKey("server-a"))).toBe(false);
  });

  it("verifies pinned SHA-256 host key fingerprints and rejects mismatches", () => {
    const serverKey = makeSyntheticSshKey("pinned-ok");
    const wrongKey = makeSyntheticSshKey("pinned-mitm");
    const fp = computeHostKeySha256(serverKey);

    const verifierOpenssh = createHostVerifier({
      host: "pinned.example.com",
      port: 22,
      hostKeyFingerprint: fp.openssh,
    });
    expect(verifierOpenssh(serverKey)).toBe(true);
    expect(verifierOpenssh(wrongKey)).toBe(false);

    const verifierHex = createHostVerifier({
      host: "pinned.example.com",
      port: 22,
      hostKeyFingerprint: fp.hex,
    });
    expect(verifierHex(serverKey)).toBe(true);
    expect(verifierHex(wrongKey)).toBe(false);
  });

  it("accepts matching plain, [host]:port, and hashed known_hosts entries and rejects changed or revoked keys", () => {
    const key22 = makeSyntheticSshKey("host-22");
    const key2222 = makeSyntheticSshKey("host-2222");
    const keyHashed = makeSyntheticSshKey("host-hashed");
    const keyRevoked = makeSyntheticSshKey("host-revoked");
    const mitmKey = makeSyntheticSshKey("mitm-changed");

    const kh = makeTempKnownHosts(
      [
        `app.example.com ssh-ed25519 ${key22.toString("base64")}`,
        `[custom.example.com]:2222 ssh-ed25519 ${key2222.toString("base64")}`,
        `${hashOpenSshHost("hashed.example.com")} ssh-ed25519 ${keyHashed.toString("base64")}`,
        `@revoked revoked.example.com ssh-ed25519 ${keyRevoked.toString("base64")}`,
        `revoked.example.com ssh-ed25519 ${keyRevoked.toString("base64")}`,
      ].join("\n") + "\n",
    );

    expect(
      createHostVerifier({
        host: "app.example.com",
        port: 22,
        knownHostsPath: kh,
      })(key22),
    ).toBe(true);
    expect(
      createHostVerifier({
        host: "app.example.com",
        port: 22,
        knownHostsPath: kh,
      })(mitmKey),
    ).toBe(false);

    expect(
      createHostVerifier({
        host: "custom.example.com",
        port: 2222,
        knownHostsPath: kh,
      })(key2222),
    ).toBe(true);
    expect(
      createHostVerifier({
        host: "custom.example.com",
        port: 22,
        knownHostsPath: kh,
      })(key2222),
    ).toBe(false);

    expect(
      createHostVerifier({
        host: "hashed.example.com",
        port: 22,
        knownHostsPath: kh,
      })(keyHashed),
    ).toBe(true);

    expect(
      createHostVerifier({
        host: "revoked.example.com",
        port: 22,
        knownHostsPath: kh,
      })(keyRevoked),
    ).toBe(false);
  });

  it("supports deliberate first-use approval while still rejecting changed keys", () => {
    const kh = makeTempKnownHosts();
    const initialKey = makeSyntheticSshKey("first-use");
    const changedKey = makeSyntheticSshKey("changed-later");

    const tofu = createHostVerifier({
      host: "new.example.com",
      port: 22,
      knownHostsPath: kh,
      approveFirstUse: true,
    });
    expect(tofu(initialKey)).toBe(true);
    expect(readFileSync(kh, "utf-8")).toContain("new.example.com ssh-ed25519");

    // Subsequent connection with a changed key MUST fail even if approveFirstUse is true.
    expect(tofu(changedKey)).toBe(false);
    // Subsequent connection with the original key succeeds without TOFU.
    expect(
      createHostVerifier({
        host: "new.example.com",
        port: 22,
        knownHostsPath: kh,
      })(initialKey),
    ).toBe(true);
  });

  it("buildVerifiedConnectConfig always attaches a hostVerifier", async () => {
    const key = makeSyntheticSshKey("cfg-key");
    const cfg = await buildVerifiedConnectConfig({
      id: "c1",
      serverName: "srv",
      host: "srv.example.com",
      port: 22,
      username: "ubuntu",
      hostKeyFingerprint: computeHostKeySha256(key).openssh,
    });
    expect(typeof cfg.hostVerifier).toBe("function");
    expect((cfg.hostVerifier as (k: Buffer) => boolean)(key)).toBe(true);
    expect(
      (cfg.hostVerifier as (k: Buffer) => boolean)(
        makeSyntheticSshKey("other"),
      ),
    ).toBe(false);
  });
});
