import { describe, expect, test } from "bun:test";
import { parseRequest } from "../../src/ssh/agentproto";
import { Cursor } from "../../src/ssh/Cursor";
import { bindingHolds } from "../../src/ssh/hostbinding";
import type { HostBinding } from "../../src/ssh/hostbinding";
import {
  bindingOf,
  bytes,
  ecdsaHostKey,
  ed25519HostKey,
  RECORDED,
  rsaHostKey,
  sessionIdOf,
  sshText,
} from "./loginvectors";
import type { TestHostKey } from "./loginvectors";

const KEYS: [string, () => TestHostKey][] = [
  ["ssh-ed25519", ed25519HostKey],
  ["ecdsa-sha2-nistp256", () => ecdsaHostKey("nistp256")],
  ["ecdsa-sha2-nistp384", () => ecdsaHostKey("nistp384")],
  ["ecdsa-sha2-nistp521", () => ecdsaHostKey("nistp521")],
  ["ssh-rsa with rsa-sha2-256", () => rsaHostKey("rsa-sha2-256")],
  ["ssh-rsa with rsa-sha2-512", () => rsaHostKey("rsa-sha2-512")],
];

/** `value` with one bit of its last byte changed. */
function flipped(value: Uint8Array): Uint8Array {
  const out = value.slice();
  out[out.length - 1] ^= 1;
  return out;
}

/** The first number (r) of an ECDSA signature blob, as it is on the wire. */
function firstNumber(signature: Uint8Array): Uint8Array {
  const outer = new Cursor(signature);
  outer.string();
  return new Cursor(outer.string()).string();
}

/** Signs one session id after the other until r has the wanted form. */
function bindingWithNumber(key: TestHostKey, wanted: (number: Uint8Array) => boolean): HostBinding {
  for (let seed = 1; ; seed += 1) {
    const binding = bindingOf(key, sessionIdOf(seed));
    if (wanted(firstNumber(binding.signature))) return binding;
  }
}

describe("bindingHolds", () => {
  test.each(KEYS)("%s: only the signature of this key over this session id holds", (_name, makeKey) => {
    const key = makeKey();
    const binding = bindingOf(key);
    expect(bindingHolds(binding)).toBe(true);
    expect(bindingHolds({ ...binding, sessionId: flipped(binding.sessionId) })).toBe(false);
    expect(bindingHolds({ ...binding, signature: flipped(binding.signature) })).toBe(false);
    expect(bindingHolds({ ...binding, hostKey: makeKey().blob })).toBe(false);
  });

  test("takes the binding of a real OpenSSH login", () => {
    const request = parseRequest(RECORDED.bind);
    if (request.type !== "session-bind") throw new Error("the recording is not a binding");
    expect(bindingHolds(request)).toBe(true);
    expect(bindingHolds({ ...request, sessionId: flipped(request.sessionId) })).toBe(false);
  });

  test("refuses an RSA signature with SHA-1", () => {
    expect(bindingHolds(bindingOf(rsaHostKey("ssh-rsa")))).toBe(false);
  });

  test("takes an ECDSA number with a leading zero, and one shorter than the curve", () => {
    const key = ecdsaHostKey("nistp256");
    expect(bindingHolds(bindingWithNumber(key, (number) => number.length === 33 && number[0] === 0))).toBe(true);
    expect(bindingHolds(bindingWithNumber(key, (number) => number.length < 32))).toBe(true);
  });

  test("refuses a signature that names the algorithm of another key type", () => {
    const binding = bindingOf(ed25519HostKey());
    const other = bindingOf(ecdsaHostKey("nistp256"));
    expect(bindingHolds({ ...binding, signature: other.signature })).toBe(false);
    const curve = new Cursor(other.signature);
    curve.string();
    const renamed = bytes(sshText("ecdsa-sha2-nistp384"), sshText(curve.string()));
    expect(bindingHolds({ ...other, signature: renamed })).toBe(false);
  });

  test("refuses extra bytes after the key or the signature", () => {
    for (const [, makeKey] of KEYS) {
      const binding = bindingOf(makeKey());
      expect(bindingHolds({ ...binding, hostKey: bytes(binding.hostKey, Uint8Array.of(0)) })).toBe(false);
      expect(bindingHolds({ ...binding, signature: bytes(binding.signature, Uint8Array.of(0)) })).toBe(false);
    }
  });

  test("an unknown key type and broken bytes give false and never throw", () => {
    const binding = bindingOf(ed25519HostKey());
    const empty = new Uint8Array(0);
    const curve = ecdsaHostKey("nistp256");
    const offCurve = bytes(sshText(curve.type), sshText("nistp256"), sshText(new Uint8Array(65).fill(4)));
    const wrongCurve = bytes(sshText(curve.type), sshText("nistp384"), sshText(new Uint8Array(97).fill(4)));
    const broken = [
      empty,
      Uint8Array.of(0, 0, 0, 9, 1),
      sshText("ssh-ed25519"),
      bytes(sshText("ssh-ed25519"), sshText(new Uint8Array(31))),
      bytes(sshText("ssh-dss"), sshText(new Uint8Array(32))),
      bytes(sshText("constructor"), sshText(new Uint8Array(32))),
      offCurve,
      wrongCurve,
    ];
    for (const hostKey of broken) expect(bindingHolds({ ...binding, hostKey })).toBe(false);
    for (const signature of [empty, Uint8Array.of(0, 0, 1, 0), sshText("ssh-ed25519")])
      expect(bindingHolds({ ...binding, signature })).toBe(false);
    const cutNumbers = bytes(sshText(curve.type), sshText(Uint8Array.of(0, 0, 0, 40, 1)));
    expect(bindingHolds({ ...bindingOf(curve), signature: cutNumbers })).toBe(false);
  });
});
