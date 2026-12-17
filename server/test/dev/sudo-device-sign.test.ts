import { describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  NO_HARDWARE_NOTICE,
  addBodyOf,
  checkAdded,
  generateKey,
  loadPublicKey,
  keygen,
  loadKey,
  pickChange,
  pickRequest,
  ticketFor,
} from "../../../scripts/dev/sudo-device-sign";
import { deviceId, fingerprint, shortFingerprint } from "../../src/sudo/hub/change";

const NONCE = "eyJ2IjoyLCJub25jZSI6InRlc3QifQ";
const NOW = 1_800_000_000;

function decodePart(part: string | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
}

function scratchFile(name: string): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "sudo-device-sign-")), name);
}

describe("sudo-device-sign", () => {
  test("a ticket has the header and claims that the helper takes, and the nonce unchanged", () => {
    const pair = generateKey();
    const ticket = ticketFor({ privateJwk: pair.privateJwk, nonce: NONCE, approver: "kir", nowSeconds: NOW });
    const parts = ticket.split(".");

    expect(parts).toHaveLength(3);
    expect(decodePart(parts[0])).toEqual({ alg: "ES256", kid: deviceId(pair.publicKey) });
    expect(decodePart(parts[1])).toEqual({
      iss: "claude-rc-device",
      aud: "claude-rc-elevate",
      sub: "kir",
      nonce: NONCE,
      iat: NOW,
      exp: NOW + 300,
    });
  });

  test("the signature verifies with the public key in the ieee-p1363 form", () => {
    const pair = generateKey();
    const ticket = ticketFor({ privateJwk: pair.privateJwk, nonce: NONCE, approver: "kir", nowSeconds: NOW });
    const [head, claims, signature] = ticket.split(".");
    const publicKey = createPublicKey({ key: { ...pair.publicKey }, format: "jwk" });
    const signatureBytes = Buffer.from(signature, "base64url");

    expect(signatureBytes).toHaveLength(64);
    expect(
      verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, signatureBytes),
    ).toBe(true);
    expect(
      verify(
        "sha256",
        Buffer.from(`${head}.x${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        signatureBytes,
      ),
    ).toBe(false);
  });

  test("keygen writes a private key with mode 600, prints the names of the shared code and refuses to overwrite", () => {
    const file = scratchFile("device.jwk");
    const lines = keygen(file);
    const stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    const pair = loadKey(file);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(stored.d).toBeString();
    expect(lines.join("\n")).toContain(fingerprint(pair.publicKey));
    expect(lines.join("\n")).toContain(shortFingerprint(fingerprint(pair.publicKey)));
    expect(lines.join("\n")).toContain(deviceId(pair.publicKey));
    expect(() => keygen(file)).toThrow(/exists/);
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(stored, null, 2) + "\n");
  });

  test("keygen also writes the public key to <file>.pub.json, mode 644, and prints its path", () => {
    const file = scratchFile("device.jwk");
    const lines = keygen(file);
    const publicFile = `${file}.pub.json`;
    const published = JSON.parse(readFileSync(publicFile, "utf8")) as Record<string, string>;

    expect(published).toEqual({ ...loadKey(file).publicKey });
    expect(Object.keys(published).sort()).toEqual(["crv", "kty", "x", "y"]);
    expect(statSync(publicFile).mode & 0o777).toBe(0o644);
    expect(lines.join("\n")).toContain(publicFile);
  });

  test("keygen refuses when the public key file exists, and writes no private key", () => {
    const file = scratchFile("device.jwk");
    writeFileSync(`${file}.pub.json`, "keep");

    expect(() => keygen(file)).toThrow(/exists/);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(`${file}.pub.json`, "utf8")).toBe("keep");
  });

  test("loadKey refuses a file that is no P-256 private key", () => {
    const file = scratchFile("bad.jwk");
    // eslint-disable-next-line id-length -- `x` and `y` are the member names that the JWK format defines
    writeFileSync(file, JSON.stringify({ kty: "EC", crv: "P-256", x: "a", y: "b" }));

    expect(() => loadKey(file)).toThrow(/private/);
  });

  test("a pending change is found in the device list with its nonce", () => {
    const changes = [
      { id: "c-done", nonce: "old", state: "approved" },
      { id: "c-1", nonce: "nonce-1", state: "pending" },
    ];

    expect(pickChange(changes, "c-1")).toEqual({ id: "c-1", nonce: "nonce-1" });
  });

  test("a change that is not pending, or missing, is refused", () => {
    const changes = [{ id: "c-done", nonce: "old", state: "approved" }];

    expect(() => pickChange(changes, "c-done")).toThrow(/not pending.*approved/);
    expect(() => pickChange(changes, "c-none")).toThrow(/no change c-none/);
  });

  test("a request is found with its nonce, and a change id is refused as a request", () => {
    const entries = [
      { id: "r-1", nodeId: "node-a", nonce: "nonce-r" },
      { id: "c-1", nodeId: "", nonce: "nonce-c" },
    ];

    expect(pickRequest(entries, "r-1")).toEqual({ id: "r-1", nonce: "nonce-r" });
    expect(() => pickRequest(entries, "c-1")).toThrow(/no sudo request c-1/);
    expect(() => pickRequest(entries, "r-none")).toThrow(/no sudo request r-none/);
  });

  test("the add body from a private key has the four public members and no d", () => {
    const pair = generateKey();
    const body = addBodyOf({ key: pair.privateJwk, name: "Test key" });

    expect(body).toEqual({ name: "Test key", key: pair.publicKey });
    expect(JSON.stringify(body)).not.toContain(pair.privateJwk.d);
    expect("d" in body.key).toBe(false);
  });

  test("the add body has the approver only when one is given", () => {
    const pair = generateKey();

    expect(addBodyOf({ key: pair.publicKey, name: "Test", approver: "kir" }).approver).toBe("kir");
    expect("approver" in addBodyOf({ key: pair.publicKey, name: "Test" })).toBe(false);
  });

  test("a public key file loads for the add, and a file that is no P-256 key is refused", () => {
    const pair = generateKey();
    const file = scratchFile("pub.json");
    writeFileSync(file, JSON.stringify(pair.publicKey));
    const bad = scratchFile("bad.json");
    writeFileSync(bad, JSON.stringify({ kty: "RSA" }));

    expect(loadPublicKey(file)).toEqual(pair.publicKey);
    expect(() => loadPublicKey(bad)).toThrow(/not a P-256/);
  });

  test("the answer of the hub must show the fingerprint of the key", () => {
    const pair = generateKey();
    const full = fingerprint(pair.publicKey);
    const short = shortFingerprint(full);

    expect(checkAdded({ id: "c-1", fingerprint: full, shortFingerprint: short }, pair.publicKey)).toEqual([
      "change: c-1",
      `short fingerprint: ${short}`,
      "next: approve the change in authentik, or run sign-change with an already trusted device",
    ]);
    expect(() => checkAdded({ id: "c-1", fingerprint: "00".repeat(32) }, pair.publicKey)).toThrow(/does not match/);
    expect(checkAdded({ id: "c-2" }, pair.publicKey)[1]).toBe(`short fingerprint: ${short}`);
  });

  test("the notice says that a key in a file gives no hardware proof", () => {
    expect(NO_HARDWARE_NOTICE).toContain("hardware");
  });
});
