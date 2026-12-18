import { describe, expect, test } from "bun:test";
import {
  deriveWrapKey,
  joinAndWipe,
  newRecovery,
  newX25519Pair,
  openWithRecovery,
  openWithX25519,
  RECOVERY_INFO,
  recoveryPublicKeyOf,
  seal,
  sealToRecovery,
  sealToX25519,
  unseal,
  VAULT_INFO,
  WrapError,
  x25519PublicOf,
} from "../../../src/ssh/hub/wrap";

const plain = new TextEncoder().encode("private key bytes");
const secret = new Uint8Array(32).fill(7);
const salt = new Uint8Array(16).fill(1);

describe("sshwrap", () => {
  test("seal and unseal round trip", async () => {
    const key = await deriveWrapKey("prf", secret, salt);
    expect(key.length).toBe(32);
    const sealed = seal(key, plain, "target:a");
    expect(unseal(key, sealed, "target:a")).toEqual(plain);
  });

  test("unseal throws with a wrong key", async () => {
    const key = await deriveWrapKey("prf", secret, salt);
    const other = await deriveWrapKey("prf", new Uint8Array(32).fill(8), salt);
    expect(() => unseal(other, seal(key, plain, "x"), "x")).toThrow(WrapError);
  });

  test("unseal throws with a different aad", async () => {
    const key = await deriveWrapKey("prf", secret, salt);
    expect(() => unseal(key, seal(key, plain, "a"), "b")).toThrow(WrapError);
  });

  test("the same secret with two salts gives two keys", async () => {
    for (const method of ["prf", "passphrase", "device"] as const) {
      const first = await deriveWrapKey(method, secret, salt);
      const second = await deriveWrapKey(method, secret, new Uint8Array(16).fill(2));
      expect(first).not.toEqual(second);
    }
  });

  test("passphrase and prf give different keys for the same bytes", async () => {
    const first = await deriveWrapKey("prf", secret, salt);
    const second = await deriveWrapKey("passphrase", secret, salt);
    expect(second.length).toBe(32);
    expect(first).not.toEqual(second);
  });

  test("device and prf give different keys for the same bytes, so a passkey secret never opens a device slot", async () => {
    const device = await deriveWrapKey("device", secret, salt);
    const passkey = await deriveWrapKey("prf", secret, salt);
    expect(device.length).toBe(32);
    expect(device).not.toEqual(passkey);
    expect(() => unseal(passkey, seal(device, plain, "vault:s1"), "vault:s1")).toThrow(WrapError);
  });

  test("recovery round trip", () => {
    const { publicKey, code } = newRecovery();
    expect(code).toMatch(/^([A-Z2-7]{4}-)+[A-Z2-7]{1,4}$/);
    const sealed = sealToRecovery(publicKey, plain, "aad");
    expect(openWithRecovery(code, sealed, "aad")).toEqual(plain);
    expect(() => openWithRecovery(code, sealed, "other")).toThrow(WrapError);
  });

  test("recovery code with a typo throws", () => {
    const { publicKey, code } = newRecovery();
    const sealed = sealToRecovery(publicKey, plain, "aad");
    const typo = (code.startsWith("A") ? "B" : "A") + code.slice(1);
    expect(() => openWithRecovery(typo, sealed, "aad")).toThrow(WrapError);
    expect(() => openWithRecovery("1!!!", sealed, "aad")).toThrow(WrapError);
  });

  test("two seals of one plain text differ", async () => {
    const key = await deriveWrapKey("prf", secret, salt);
    expect(seal(key, plain, "a")).not.toEqual(seal(key, plain, "a"));
    const { publicKey } = newRecovery();
    expect(sealToRecovery(publicKey, plain, "a")).not.toBe(sealToRecovery(publicKey, plain, "a"));
  });

  test("recoveryPublicKeyOf matches the public key that newRecovery returned", () => {
    for (let round = 0; round < 5; round++) {
      const { publicKey, code } = newRecovery();
      expect(recoveryPublicKeyOf(code)).toBe(publicKey);
      expect(recoveryPublicKeyOf(code.toLowerCase().replaceAll("-", " "))).toBe(publicKey);
    }
  });

  test("recoveryPublicKeyOf throws WrapError for a bad code", () => {
    const { code } = newRecovery();
    expect(() => recoveryPublicKeyOf("")).toThrow(WrapError);
    expect(() => recoveryPublicKeyOf("1!!!")).toThrow(WrapError);
    expect(() => recoveryPublicKeyOf(code.slice(0, 20))).toThrow(WrapError);
  });
});

describe("x25519 seals", () => {
  // Made by the recovery code of the release before the general seals. It must still open.
  const fixed = {
    code: "D46X-A3O4-JA25-SQ4T-E2LG-C67F-QLVF-QP4L-MB5Q-MCZX-VHB3-KV6J-OK3A",
    publicKey: "cLvYBaoL3j7zqTt4AQVrz9N44m5VC4xKDKfzwG1QTGk",
    sealed: "TDK19kUMesvkUqibEcvm7we1aiyhKUjm6ppmiKBwQmL1xwEp7R7v2ve4kGt5N5Xrc0xkbLxu4qpBkzzGudNDG7r-eVx2bl-JhupHpA",
  };

  test("a round trip opens with the private key", () => {
    const pair = newX25519Pair();
    const sealed = sealToX25519(pair.publicKey, plain, "web", VAULT_INFO);
    expect(openWithX25519(pair.privateKey, sealed, "web", VAULT_INFO)).toEqual(plain);
    expect(x25519PublicOf(pair.privateKey)).toBe(pair.publicKey);
  });

  test("a wrong aad, key, info or a damaged value throws WrapError", () => {
    const pair = newX25519Pair();
    const sealed = sealToX25519(pair.publicKey, plain, "web", VAULT_INFO);
    expect(() => openWithX25519(pair.privateKey, sealed, "other", VAULT_INFO)).toThrow(WrapError);
    expect(() => openWithX25519(newX25519Pair().privateKey, sealed, "web", VAULT_INFO)).toThrow(WrapError);
    expect(() => openWithX25519(pair.privateKey, sealed, "web", RECOVERY_INFO)).toThrow(WrapError);
    expect(() => openWithX25519(pair.privateKey, sealed.slice(0, 40), "web", VAULT_INFO)).toThrow(WrapError);
    expect(() => openWithX25519(new Uint8Array(5), sealed, "web", VAULT_INFO)).toThrow(WrapError);
  });

  test("a bad public key throws WrapError", () => {
    expect(() => sealToX25519("short", plain, "web", VAULT_INFO)).toThrow(WrapError);
  });

  test("a recovery value of the older code still opens", () => {
    expect(new TextDecoder().decode(openWithRecovery(fixed.code, fixed.sealed, "web"))).toBe("fixed seed bytes");
    expect(recoveryPublicKeyOf(fixed.code)).toBe(fixed.publicKey);
  });

  test("a recovery seal is a vault seal with the recovery info", () => {
    const { publicKey, code } = newRecovery();
    const sealed = sealToRecovery(publicKey, plain, "web");
    const raw = sealToX25519(publicKey, plain, "web", RECOVERY_INFO);
    expect(openWithRecovery(code, raw, "web")).toEqual(plain);
    expect(openWithRecovery(code, sealed, "web")).toEqual(plain);
  });
});

describe("joinAndWipe", () => {
  test("returns the joined bytes in a fresh array and zeroes every part", () => {
    const first = Buffer.from([1, 2, 3]);
    const second = Buffer.from([4, 5]);
    const joined = joinAndWipe([first, second]);
    expect([...joined]).toEqual([1, 2, 3, 4, 5]);
    expect([...first]).toEqual([0, 0, 0]);
    expect([...second]).toEqual([0, 0]);
    // A fresh array: no part of the shared Buffer pool holds the seed.
    expect(joined.buffer).not.toBe(first.buffer);
    expect(joined.byteOffset).toBe(0);
    expect(joined.buffer.byteLength).toBe(5);
  });
});
