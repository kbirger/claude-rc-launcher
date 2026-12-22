import { SignJWT } from "jose";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  certFingerprint,
  createProofVerifier,
  loadOrCreateHubKey,
  ProofError,
  signProof,
} from "../../src/auth/hubproof";
import type { HubKey, ProofRequest } from "../../src/auth/hubproof";
import { ensureNodeCert } from "../../src/hosts/tls";
import { actStore } from "../../src/roles";
import { rejection, rejectionOf } from "../support";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "rc-hubproof-"));
const AUD = "sha256:" + "ab".repeat(32);
const NOW = 1_800_000_000_000;
const req: ProofRequest = { method: "POST", pathAndQuery: "/api/x?y=1", body: '{"a":1}' };
const bh = createHash("sha256").update(req.body).digest("hex");
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

function counter() {
  let count = 0;
  return () => `jti-${++count}`;
}

async function setup() {
  const key = await loadOrCreateHubKey(tmp());
  const verify = createProofVerifier({ keys: [key.publicKey], selfFingerprint: AUD, now: () => NOW });
  return { key, verify };
}

const sign = (
  key: HubKey,
  {
    request = req,
    aud = AUD,
    now = NOW,
    jti = counter(),
  }: { request?: typeof req; aud?: string; now?: number; jti?: () => string } = {},
) => signProof(key, request, aud, { now: () => now, jti });

describe("hub proof", () => {
  test("round trip: a signed proof verifies", async () => {
    const { key, verify } = await setup();
    await verify(await sign(key), req);
  });

  test("rejects a wrong aud", async () => {
    const { key, verify } = await setup();
    await rejectionOf(verify(await sign(key, { aud: "sha256:" + "cd".repeat(32) }), req), ProofError);
  });

  test("rejects an expired proof", async () => {
    const { key, verify } = await setup();
    await rejectionOf(verify(await sign(key, { now: NOW - 40_000 }), req), ProofError);
  });

  test("rejects a missing exp", async () => {
    const { key, verify } = await setup();
    const token = await new SignJWT({ htm: "POST", htu: req.pathAndQuery, bh, jti: "j" })
      .setProtectedHeader({ alg: "EdDSA", kid: key.kid })
      .setIssuer("claude-rc-hub")
      .setAudience(AUD)
      .setIssuedAt(NOW / 1000)
      .sign(key.privateKey);
    const error = await rejectionOf(verify(token, req), ProofError);
    expect(error.message).toMatch(/exp/i);
  });

  test("rejects exp - iat of 61 s", async () => {
    const { key, verify } = await setup();
    const iat = NOW / 1000;
    const token = await new SignJWT({ htm: req.method, htu: req.pathAndQuery, bh, jti: "long" })
      .setProtectedHeader({ alg: "EdDSA", kid: key.kid })
      .setIssuer("claude-rc-hub")
      .setAudience(AUD)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 61)
      .sign(key.privateKey);
    const error = await rejectionOf(verify(token, req), ProofError);
    expect(error.message).toMatch(/lifetime/i);
  });

  test("rejects a changed method, path or body", async () => {
    const { key, verify } = await setup();
    const first = await sign(key);
    await rejectionOf(verify(first, { ...req, method: "GET" }), ProofError);
    const second = await sign(key);
    await rejectionOf(verify(second, { ...req, pathAndQuery: "/api/x?y=2" }), ProofError);
    const third = await sign(key);
    await rejectionOf(verify(third, { ...req, body: '{"a":2}' }), ProofError);
  });

  test("rejects the same jti twice", async () => {
    const { key, verify } = await setup();
    const token = await sign(key);
    await verify(token, req);
    await rejectionOf(verify(token, req), ProofError);
  });

  test("rejects an HS256 token signed with the public key bytes", async () => {
    const { key, verify } = await setup();
    const secret = new Uint8Array(Buffer.from(key.publicKey, "base64url"));
    const token = await new SignJWT({ htm: "POST", htu: req.pathAndQuery, bh, jti: "h" })
      .setProtectedHeader({ alg: "HS256", kid: key.kid })
      .setIssuer("claude-rc-hub")
      .setAudience(AUD)
      .setIssuedAt(NOW / 1000)
      .setExpirationTime(NOW / 1000 + 30)
      .sign(secret);
    const error = await rejectionOf(verify(token, req), ProofError);
    expect(error.message).toMatch(/not allowed/i);
  });

  test("rejects an alg none token", async () => {
    const { key, verify } = await setup();
    const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = `${enc({ alg: "none", kid: key.kid })}.${enc({ iss: "claude-rc-hub", aud: AUD, iat: NOW / 1000, exp: NOW / 1000 + 30, jti: "n", htm: "POST", htu: req.pathAndQuery, bh })}.`;
    const error = await rejectionOf(verify(token, req), ProofError);
    expect(error.message).toMatch(/not allowed/i);
  });

  test("rejects an unknown kid", async () => {
    const { verify } = await setup();
    const other = await loadOrCreateHubKey(tmp());
    await rejectionOf(verify(await sign(other), req), ProofError);
  });

  test("accepts clock skew of 4 s and rejects 6 s", async () => {
    const { key } = await setup();
    const at = (ms: number) => createProofVerifier({ keys: [key.publicKey], selfFingerprint: AUD, now: () => ms });
    // sign at NOW; exp = NOW + 30 s. Verify 34 s later (4 s past exp) and 36 s later (6 s past exp).
    await at(NOW + 34_000)(await sign(key), req);
    await rejectionOf(at(NOW + 36_000)(await sign(key), req), ProofError);
    // iat in the future
    await at(NOW - 4_000)(await sign(key), req);
    await rejectionOf(at(NOW - 6_000)(await sign(key), req), ProofError);
  });
});

describe("loadOrCreateHubKey", () => {
  test("creates the file with mode 0600 and returns the same kid on the second call", async () => {
    const dir = tmp();
    const first = await loadOrCreateHubKey(dir);
    expect(statSync(path.join(dir, "hub-key.pem")).mode & 0o777).toBe(0o600);
    const second = await loadOrCreateHubKey(dir);
    expect(second.kid).toBe(first.kid);
    expect(second.publicKey).toBe(first.publicKey);
  });

  test("throws and does not overwrite when the file is corrupt", async () => {
    const dir = tmp();
    const file = path.join(dir, "hub-key.pem");
    writeFileSync(file, "not a key", { mode: 0o600 });
    await rejection(loadOrCreateHubKey(dir));
    expect(readFileSync(file, "utf8")).toBe("not a key");
  });

  test("throws with a plain next step and does not overwrite when the file is empty", async () => {
    const dir = tmp();
    const file = path.join(dir, "hub-key.pem");
    writeFileSync(file, "", { mode: 0o600 });
    const error = await rejection(loadOrCreateHubKey(dir));
    expect(error.message).toContain(
      `cannot parse ${file}. If the file is empty or damaged, delete it and restart the hub, then update the hub key on every node (see "Rotating the hub key" in docs/multi-host.md).`,
    );
    expect(readFileSync(file, "utf8")).toBe("");
  });

  test("throws and does not replace the path when it cannot be read (a directory, which fails for root too)", async () => {
    const dir = tmp();
    const file = path.join(dir, "hub-key.pem");
    mkdirSync(file);
    const error = await rejection(loadOrCreateHubKey(dir));
    expect(error.message).toContain(`cannot read hub key ${file}`);
    expect(statSync(file).isDirectory()).toBe(true);
  });

  test("kid is 16 hex characters and publicKey is 32 raw bytes", async () => {
    const hubKey = await loadOrCreateHubKey(tmp());
    expect(hubKey.kid).toMatch(/^[0-9a-f]{16}$/);
    expect(Buffer.from(hubKey.publicKey, "base64url")).toHaveLength(32);
    expect(b64u(Buffer.from(hubKey.publicKey, "base64url"))).toBe(hubKey.publicKey);
  });
});

describe("certFingerprint", () => {
  test("returns sha256:<hex> matching ensureNodeCert", async () => {
    const cert = await ensureNodeCert({ dir: tmp(), names: ["localhost"] });
    expect(certFingerprint(cert.certPem)).toBe(`sha256:${cert.fingerprintSha256}`);
  });
});

describe("acting user in the proof", () => {
  test("a proof signed inside actStore carries the user and the role", async () => {
    const { key, verify } = await setup();
    const jwt = await actStore.run({ sub: "kir", role: "write" }, () => sign(key));
    expect(await verify(jwt, req)).toEqual({ actSub: "kir", actRole: "write" });
  });
  test("the readable name and the run-as list travel with the stable subject", async () => {
    const { key, verify } = await setup();
    const actor = { sub: "8f1c", role: "admin", name: "kir", runAs: ["kirill", "root"] };
    const jwt = await actStore.run(actor, () => sign(key));
    expect(await verify(jwt, req)).toEqual({
      actSub: "8f1c",
      actRole: "admin",
      actName: "kir",
      actRunAs: ["kirill", "root"],
    });
  });
  test("an empty run-as list stays an empty list, so the node allows only its service user", async () => {
    const { key, verify } = await setup();
    const jwt = await actStore.run({ sub: "8f1c", role: "write", runAs: [] }, () => sign(key));
    expect(((await verify(jwt, req)) as { actRunAs?: string[] }).actRunAs).toEqual([]);
  });
  test("a run-as value that is not a list counts as an empty list, never as no list", async () => {
    const { key, verify } = await setup();
    const jwt = await new SignJWT({ htm: req.method, htu: req.pathAndQuery, bh, jti: "bad-run-as", act_run_as: "root" })
      .setProtectedHeader({ alg: "EdDSA", kid: key.kid })
      .setIssuer("claude-rc-hub")
      .setAudience(AUD)
      .setIssuedAt(NOW / 1000)
      .setExpirationTime(NOW / 1000 + 30)
      .sign(key.privateKey);
    expect(((await verify(jwt, req)) as { actRunAs?: string[] }).actRunAs).toEqual([]);
  });
  test("a proof signed outside any request is for the system", async () => {
    const { key, verify } = await setup();
    expect(await verify(await sign(key), req)).toEqual({ actSub: "system", actRole: "system" });
  });
  test("a long name is cut to 128 characters", async () => {
    const { key, verify } = await setup();
    const jwt = await actStore.run({ sub: "x".repeat(300), role: "read" }, () => sign(key));
    expect(((await verify(jwt, req)) as { actSub: string }).actSub).toHaveLength(128);
  });
  test("a proof from an older hub has no acting user", async () => {
    const { key, verify } = await setup();
    const jwt = await new SignJWT({ htm: req.method, htu: req.pathAndQuery, bh, jti: "old-1" })
      .setProtectedHeader({ alg: "EdDSA", kid: key.kid })
      .setIssuer("claude-rc-hub")
      .setAudience(AUD)
      .setIssuedAt(NOW / 1000)
      .setExpirationTime(NOW / 1000 + 30)
      .sign(key.privateKey);
    expect(await verify(jwt, req)).toEqual({});
  });
});
