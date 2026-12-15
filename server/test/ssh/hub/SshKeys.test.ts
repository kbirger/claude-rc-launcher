import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyError } from "../../../src/ssh/hub/KeyError";
import { SshKeys } from "../../../src/ssh/hub/SshKeys";
import { SshKeyStore } from "../../../src/ssh/hub/SshKeyStore";
import type { UnlockSecret } from "../../../src/ssh/hub/SshKeyStore";
import { SshVaultStore } from "../../../src/ssh/hub/SshVaultStore";
import { deriveWrapKey, newRecovery } from "../../../src/ssh/hub/wrap";

const oldPasskey = { method: "prf", secret: new Uint8Array(32).fill(7) } satisfies UnlockSecret;
const newPasskey: UnlockSecret = { method: "prf", secret: new Uint8Array(32).fill(5), credentialId: "cred" };
const phrase = {
  method: "passphrase",
  secret: new TextEncoder().encode("an old passphrase"),
} satisfies UnlockSecret;
const data = new TextEncoder().encode("data");
let dir: string;
let keysFile: string;
let vaultFile: string;
let recovery: ReturnType<typeof newRecovery>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sshkeys-"));
  keysFile = join(dir, "keys.json");
  vaultFile = join(dir, "vault.json");
  recovery = newRecovery();
});

afterEach(() => rm(dir, { recursive: true, force: true }));

function build(): SshKeys {
  return new SshKeys(new SshKeyStore(keysFile), new SshVaultStore(vaultFile), () =>
    rename(keysFile, join(dir, "keys.v1.json")),
  );
}

/** A version 1 hub with the keys `web` and `provisioner:web` under `unlock`. */
async function legacyHub(unlock: UnlockSecret & { method: "prf" | "passphrase" }): Promise<Map<string, Uint8Array>> {
  const legacy = new SshKeyStore(keysFile);
  await legacy.setup({
    method: unlock.method,
    ...(unlock.method === "prf" ? { credentialId: "cred" } : {}),
    recoveryPublicKey: recovery.publicKey,
  });
  await legacy.create("web", unlock);
  await legacy.create("web", unlock, "provisioner");
  const signatures = new Map<string, Uint8Array>();

  for (const slot of ["main", "provisioner"] as const) {
    const key = await legacy.open("web", unlock, slot);
    signatures.set(slot, key.sign(data));
    key.destroy();
  }

  return signatures;
}

async function failure(promise: Promise<unknown>): Promise<KeyError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(KeyError);
  return error as KeyError;
}

async function signWith(keys: SshKeys, unlock: UnlockSecret, slot: "main" | "provisioner" = "main") {
  const key = await keys.open("web", unlock, slot);
  const signature = key.sign(data);
  key.destroy();
  return signature;
}

/** A PRF secret of the old passkey for the salt of each key of `keys.json`: the passkey gives the same bytes for every salt in these tests. */
const tapsFor = (ids: string[]) => new Map(ids.map((id) => [id, new Uint8Array(32).fill(7)]));

describe("ssh keys over two stores", () => {
  test("a new hub sets up at version 2 and makes keys with no unlock", async () => {
    const keys = build();
    const { id } = keys.beginSlot("prf", "Pixel");
    await keys.setup({
      slot: { id, secret: newPasskey.secret, credentialId: "cred" },
      recoveryPublicKey: recovery.publicKey,
    });
    expect(keys.version()).toBe(2);
    await keys.create("web");
    expect(keys.hasKey("web")).toBe(true);
    expect(existsSync(keysFile)).toBe(false);
    expect(keys.method()).toBe("prf");
    expect(keys.credentialId()).toBe("cred");
  });

  test("the method for an older client skips a device slot", async () => {
    const keys = build();
    const device = { method: "device", secret: new Uint8Array(32).fill(3) } satisfies UnlockSecret;
    const first = keys.beginSlot("device", "Phone");
    await keys.setup({ slot: { id: first.id, secret: device.secret }, recoveryPublicKey: recovery.publicKey });
    expect(keys.method()).toBeUndefined();

    const second = keys.beginSlot("passphrase", "Backup");
    await keys.addSlot({ slot: { id: second.id, secret: phrase.secret }, unlock: { ...device, slotId: first.id } });
    expect(keys.slots().map((slot) => slot.type)).toEqual(["device", "passphrase"]);
    expect(keys.method()).toBe("passphrase");
  });

  test("version 1 opens keys but makes none and has no slots", async () => {
    await legacyHub(oldPasskey);
    const keys = build();
    expect(keys.version()).toBe(1);
    expect(keys.slots()).toEqual([]);
    expect((await failure(keys.create("db"))).code).toBe("needs-migration");
    expect((await failure(keys.rotate(oldPasskey))).code).toBe("needs-migration");
    expect(keys.unlockInfo().legacyKeys.map((entry) => entry.key)).toEqual(["web", "provisioner:web"]);
    (await keys.open("web", oldPasskey)).destroy();
  });

  test("a setup is refused while keys.json is set up", async () => {
    await legacyHub(oldPasskey);
    const keys = build();
    const { id } = keys.beginSlot("prf", "Pixel");
    const error = await failure(keys.setup({ slot: { id, ...newPasskey }, recoveryPublicKey: recovery.publicKey }));
    expect(error.code).toBe("already-set-up");
  });
});

describe("the migration", () => {
  test("with the recovery code: same keys, a new slot, and keys.json renamed", async () => {
    const before = await legacyHub(oldPasskey);
    const keys = build();
    const { id } = keys.beginSlot("prf", "Pixel");
    const made = await keys.migrate({ code: recovery.code }, { id, secret: newPasskey.secret, credentialId: "cred" });
    expect(made.name).toBe("Pixel");
    expect(keys.version()).toBe(2);
    expect(existsSync(keysFile)).toBe(false);
    expect(existsSync(join(dir, "keys.v1.json"))).toBe(true);
    // Ed25519 signatures are deterministic: the same key signs the same bytes.
    expect(await signWith(keys, newPasskey)).toEqual(before.get("main") ?? new Uint8Array());
    expect(await signWith(keys, newPasskey, "provisioner")).toEqual(before.get("provisioner") ?? new Uint8Array());
    await keys.create("db");
    const restarted = build();
    expect(restarted.version()).toBe(2);
    expect(await signWith(restarted, newPasskey)).toEqual(before.get("main") ?? new Uint8Array());
  });

  test("the recovery code of a version 1 hub migrates through recover", async () => {
    await legacyHub(oldPasskey);
    const keys = build();
    const { id } = keys.beginSlot("passphrase", "Backup");
    await keys.recover({ code: recovery.code, slot: { id, secret: phrase.secret } });
    expect(keys.version()).toBe(2);
    (await keys.open("web", phrase)).destroy();
  });

  test("with the passphrase", async () => {
    const before = await legacyHub(phrase);
    const keys = build();
    const { id } = keys.beginSlot("passphrase", "Backup");
    await keys.migrate({ passphrase: phrase.secret }, { id, secret: phrase.secret });
    expect(await signWith(keys, phrase)).toEqual(before.get("main") ?? new Uint8Array());
  });

  test("with passkey taps for every key", async () => {
    const before = await legacyHub(oldPasskey);
    const keys = build();
    const { id } = keys.beginSlot("prf", "Pixel");
    await keys.migrate({ secrets: tapsFor(["web", "provisioner:web"]) }, { id, ...newPasskey });
    expect(await signWith(keys, newPasskey)).toEqual(before.get("main") ?? new Uint8Array());
  });

  test("taps that miss a key, a wrong code or a wrong passphrase change nothing", async () => {
    await legacyHub(oldPasskey);
    const keys = build();
    const { id } = keys.beginSlot("prf", "Pixel");
    const slot = { id, ...newPasskey };
    expect((await failure(keys.migrate({ secrets: tapsFor(["web"]) }, slot))).code).toBe("wrong-unlock");
    expect((await failure(keys.migrate({ code: newRecovery().code }, slot))).code).toBe("wrong-recovery-code");
    expect((await failure(keys.migrate({ passphrase: phrase.secret }, slot))).code).toBe("wrong-unlock");
    expect(keys.version()).toBe(1);
    expect(existsSync(keysFile)).toBe(true);
    expect(existsSync(vaultFile)).toBe(false);
  });

  test("a key that waits for a re-wrap migrates only with the recovery code", async () => {
    await legacyHub(oldPasskey);
    const legacy = new SshKeyStore(keysFile);
    await legacy.beginRecovery({ code: recovery.code, method: "prf", credentialId: "cred2" });
    const keys = build();
    const { id } = keys.beginSlot("prf", "Pixel");
    const slot = { id, ...newPasskey };
    expect((await failure(keys.migrate({ secrets: tapsFor(["web", "provisioner:web"]) }, slot))).code).toBe(
      "needs-rewrap",
    );
    await keys.migrate({ code: recovery.code }, slot);
    expect(keys.version()).toBe(2);
  });

  test("a hub that stopped after the write and before the rename uses the vault", async () => {
    await legacyHub(oldPasskey);
    const keys = new SshKeys(new SshKeyStore(keysFile), new SshVaultStore(vaultFile), () =>
      Promise.reject(new Error("stopped")),
    );
    const { id } = keys.beginSlot("prf", "Pixel");
    const stopped = await keys.migrate({ code: recovery.code }, { id, ...newPasskey }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(stopped).toEqual(new Error("stopped"));
    expect(existsSync(keysFile)).toBe(true);
    const restarted = build();
    expect(restarted.version()).toBe(2);
    (await restarted.open("web", newPasskey)).destroy();
  });

  test("the salt of version 2 is the salt of the first slot, for an older client", async () => {
    await legacyHub(oldPasskey);
    const keys = build();
    const { id, salt } = keys.beginSlot("prf", "Pixel");
    await keys.migrate({ code: recovery.code }, { id, ...newPasskey });
    expect(await keys.saltFor("web")).toBe(salt);
    const derived = await deriveWrapKey("prf", newPasskey.secret, Buffer.from(salt, "base64url"));
    expect(derived).toHaveLength(32);
  });
});
