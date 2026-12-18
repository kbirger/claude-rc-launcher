import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyError } from "../../../src/ssh/hub/KeyError";
import type { UnlockSecret } from "../../../src/ssh/hub/SshKeyStore";
import { SshVaultStore } from "../../../src/ssh/hub/SshVaultStore";
import { newRecovery } from "../../../src/ssh/hub/wrap";

const passkey = (fill: number, credentialId = `cred${fill}`): UnlockSecret => ({
  method: "prf",
  secret: new Uint8Array(32).fill(fill),
  credentialId,
});
interface VaultFile {
  version: number;
  vaultPublicKey: string;
  keys: Record<string, { publicKey: string; sealed: string }>;
}

const readVault = async (): Promise<VaultFile> => JSON.parse(await readFile(file, "utf8")) as VaultFile;

const passphrase = (text: string): UnlockSecret => ({ method: "passphrase", secret: new TextEncoder().encode(text) });
const data = new TextEncoder().encode("data to sign");
let dir: string;
let file: string;
let recovery: ReturnType<typeof newRecovery>;
let clock: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sshvault-"));
  file = join(dir, "ssh", "vault.json");
  recovery = newRecovery();
  clock = Date.parse("2026-12-14T10:00:00Z");
});

afterEach(() => rm(dir, { recursive: true, force: true }));

const newStore = (path: string | undefined = file) => new SshVaultStore(path, () => clock);

/** A store set up with the passkey `cred7`. */
async function ready(path: string | undefined = file): Promise<SshVaultStore> {
  const store = newStore(path);
  const { id } = store.beginSlot("prf", "Pixel");
  await store.setup({ slot: { id, ...secretOf(passkey(7)) }, recoveryPublicKey: recovery.publicKey });
  return store;
}

function secretOf(unlock: UnlockSecret) {
  return { secret: unlock.secret, ...(unlock.credentialId === undefined ? {} : { credentialId: unlock.credentialId }) };
}

/** Adds a slot for `unlock`, opened with `by`. */
async function addSlot(store: SshVaultStore, unlock: UnlockSecret, by: UnlockSecret, name = "Other") {
  const { id } = store.beginSlot(unlock.method, name);
  return store.addSlot({ slot: { id, ...secretOf(unlock) }, unlock: by });
}

async function failure(promise: Promise<unknown>): Promise<KeyError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(KeyError);
  return error as KeyError;
}

async function signs(store: SshVaultStore, targetId: string, unlock: UnlockSecret): Promise<Uint8Array> {
  const key = await store.open(targetId, unlock);
  const signature = key.sign(data);
  key.destroy();
  return signature;
}

function verifies(publicLine: string, signature: Uint8Array): boolean {
  const blob = Buffer.from(publicLine.split(" ")[1] ?? "", "base64");
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), blob.subarray(blob.length - 32)]);
  return verify(null, data, createPublicKey({ key: spki, format: "der", type: "spki" }), signature);
}

describe("the vault store", () => {
  test("setup makes a vault with one slot, and create needs no unlock", async () => {
    const store = await ready();
    expect(store.isSetUp()).toBe(true);
    expect(store.slots()).toEqual([
      {
        id: store.slots()[0]?.id,
        type: "prf",
        name: "Pixel",
        credentialId: "cred7",
        addedAt: "2026-12-14T10:00:00.000Z",
      },
    ]);
    const { publicLine } = await store.create("web");
    expect(publicLine).toMatch(/^ssh-ed25519 \S+ claude-rc:web$/);
    expect(store.publicLine("web")).toBe(publicLine);
    expect(verifies(publicLine, await signs(store, "web", passkey(7)))).toBe(true);
  });

  test("a second setup is refused", async () => {
    const store = await ready();
    const { id } = store.beginSlot("passphrase", "Backup");
    const error = await failure(
      store.setup({ slot: { id, secret: new Uint8Array(12) }, recoveryPublicKey: recovery.publicKey }),
    );
    expect(error.code).toBe("already-set-up");
  });

  test("setup refuses a bad recovery public key", async () => {
    const store = newStore();
    const { id } = store.beginSlot("prf", "Pixel");
    const error = await failure(store.setup({ slot: { id, ...secretOf(passkey(7)) }, recoveryPublicKey: "bad" }));
    expect(error.code).toBe("bad-recovery-key");
    expect(store.isSetUp()).toBe(false);
  });

  test("a wrong secret is wrong-unlock, an unknown passkey is no-slot, a missing key is no-key", async () => {
    const store = await ready();
    await store.create("web");
    expect((await failure(store.open("web", passkey(8, "cred7")))).code).toBe("wrong-unlock");
    expect((await failure(store.open("web", passkey(7, "other")))).code).toBe("no-slot");
    expect((await failure(store.open("web", passphrase("long enough phrase")))).code).toBe("no-slot");
    expect((await failure(store.open("nope", passkey(7)))).code).toBe("no-key");
    expect((await failure(new SshVaultStore().open("web", passkey(7)))).code).toBe("no-key");
  });

  test("an old client without a credential id opens with the one passkey slot", async () => {
    const store = await ready();
    await store.create("web");
    const legacy = { method: "prf" as const, secret: new Uint8Array(32).fill(7) };
    expect(verifies(store.publicLine("web"), await signs(store, "web", legacy))).toBe(true);
  });

  test("an open marks the last use of its slot", async () => {
    const store = await ready();
    await store.create("web");
    clock += 60_000;
    await signs(store, "web", passkey(7));
    expect(store.slots()[0]?.lastUsedAt).toBe("2026-12-14T10:01:00.000Z");
  });

  test("the file has mode 600, survives a restart and never holds a seed", async () => {
    const store = await ready();
    await store.create("web");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const again = newStore();
    expect(again.slots()).toEqual(store.slots());
    expect(verifies(store.publicLine("web"), await signs(again, "web", passkey(7)))).toBe(true);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("secret");
    expect((JSON.parse(text) as VaultFile).version).toBe(2);
  });

  test("a missing, damaged or wrong-version file is an empty store", async () => {
    expect(newStore().isSetUp()).toBe(false);
    await writeFile(join(dir, "bad.json"), "{not json");
    expect(newStore(join(dir, "bad.json")).isSetUp()).toBe(false);
    await writeFile(join(dir, "v1.json"), JSON.stringify({ version: 1, method: "prf" }));
    expect(newStore(join(dir, "v1.json")).isSetUp()).toBe(false);
  });

  test("a sealed key moved to another target does not open", async () => {
    const store = await ready();
    await store.create("web");
    await store.create("db");
    const json = await readVault();
    json.keys.db = { publicKey: json.keys.db.publicKey, sealed: json.keys.web.sealed };
    await writeFile(file, JSON.stringify(json));
    const moved = newStore();
    expect((await failure(moved.open("db", passkey(7)))).code).toBe("wrong-unlock");
  });

  test("create refuses a second key, and the provisioner slot has its own key", async () => {
    const store = await ready();
    await store.create("web");
    const twice = await store.create("web").then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(twice).toEqual(new Error("the target has a key already"));
    const provisioner = await store.create("web", "provisioner");
    expect(provisioner.publicLine).toMatch(/claude-rc-provisioner:web$/);
    expect(provisioner.publicLine).not.toBe(store.publicLine("web"));
    await store.removeKey("web", "provisioner");
    expect(store.hasKey("web", "provisioner")).toBe(false);
    await store.remove("web");
    expect(store.hasKey("web")).toBe(false);
  });
});

describe("unlock slots", () => {
  test("a second passkey and a passphrase each open every key", async () => {
    const store = await ready();
    await store.create("web");
    await store.create("db");
    await addSlot(store, passkey(9), passkey(7), "YubiKey");
    await addSlot(store, passphrase("a long passphrase"), passkey(9), "Backup");
    expect(store.slots().map((slot) => slot.name)).toEqual(["Pixel", "YubiKey", "Backup"]);

    for (const unlock of [passkey(7), passkey(9), passphrase("a long passphrase")]) {
      expect(verifies(store.publicLine("db"), await signs(store, "db", unlock))).toBe(true);
    }

    expect(store.unlockInfo().map((slot) => slot.salt)).toHaveLength(3);
    expect(new Set(store.unlockInfo().map((slot) => slot.salt)).size).toBe(3);
  });

  test("a new key made after a slot is added opens with that slot", async () => {
    const store = await ready();
    await addSlot(store, passkey(9), passkey(7));
    await store.create("later");
    expect(verifies(store.publicLine("later"), await signs(store, "later", passkey(9)))).toBe(true);
  });

  test("a slot with a wrong existing unlock is not saved", async () => {
    const store = await ready();
    const error = await failure(addSlot(store, passkey(9), passkey(8, "cred7")));
    expect(error.code).toBe("wrong-unlock");
    expect(store.slots()).toHaveLength(1);
  });

  test("a second passphrase, the same passkey twice and an 11th slot are refused", async () => {
    const store = await ready();
    await addSlot(store, passphrase("first passphrase"), passkey(7));
    expect((await failure(addSlot(store, passphrase("second passphrase"), passkey(7)))).code).toBe("slot-refused");
    expect((await failure(addSlot(store, passkey(5, "cred7"), passkey(7)))).code).toBe("slot-refused");
    for (let fill = 10; fill < 18; fill++) await addSlot(store, passkey(fill), passkey(7));
    expect(store.slots()).toHaveLength(10);
    expect((await failure(addSlot(store, passkey(40), passkey(7)))).code).toBe("slot-refused");
  });

  test("a pending slot expires after 5 minutes", async () => {
    const store = await ready();
    const { id } = store.beginSlot("prf", "Late");
    clock += 5 * 60_000;
    const error = await failure(store.addSlot({ slot: { id, ...secretOf(passkey(9)) }, unlock: passkey(7) }));
    expect(error.code).toBe("slot-refused");
  });

  test("a bad slot name is refused", () => {
    const store = newStore();
    expect(() => store.beginSlot("prf", "   ")).toThrow("the slot name is not valid");
    expect(() => store.beginSlot("prf", "x".repeat(41))).toThrow("the slot name is not valid");
  });

  test("remove needs another slot, and the last slot stays", async () => {
    const store = await ready();
    const first = store.slots()[0]?.id ?? "";
    expect((await failure(store.removeSlot(first, passkey(7)))).code).toBe("last-slot");
    const second = await addSlot(store, passkey(9), passkey(7));
    expect((await failure(store.removeSlot(first, passkey(7)))).code).toBe("wrong-unlock");
    expect((await failure(store.removeSlot("unknown", passkey(7)))).code).toBe("no-slot");
    await store.removeSlot(first, passkey(9));
    expect(store.slots().map((slot) => slot.id)).toEqual([second.id]);
    await store.create("web");
    expect((await failure(store.open("web", passkey(7)))).code).toBe("no-slot");
  });

  test("rotate keeps the slot that unlocked and the recovery code, and every key still opens", async () => {
    const store = await ready();
    await store.create("web");
    await store.create("web", "provisioner");
    const before = store.publicLine("web");
    await addSlot(store, passkey(9), passkey(7));
    const vaultBefore = (await readVault()).vaultPublicKey;
    await store.rotate(passkey(9));
    expect((await readVault()).vaultPublicKey).not.toBe(vaultBefore);
    expect(store.slots().map((slot) => slot.credentialId)).toEqual(["cred9"]);
    expect(store.publicLine("web")).toBe(before);
    expect(verifies(before, await signs(store, "web", passkey(9)))).toBe(true);
    expect((await failure(store.open("web", passkey(7)))).code).toBe("no-slot");
    const { id } = store.beginSlot("prf", "New");
    await store.recover({ code: recovery.code, slot: { id, ...secretOf(passkey(3)) } });
    expect(verifies(before, await signs(store, "web", passkey(3)))).toBe(true);
  });

  test("recover with the code makes the new slot the only one, and a wrong code changes nothing", async () => {
    const store = await ready();
    await store.create("web");
    await addSlot(store, passphrase("a long passphrase"), passkey(7));
    const { id } = store.beginSlot("prf", "New phone");
    const wrong = await failure(store.recover({ code: newRecovery().code, slot: { id, ...secretOf(passkey(3)) } }));
    expect(wrong.code).toBe("wrong-recovery-code");
    expect(store.slots()).toHaveLength(2);
    const made = await store.recover({ code: recovery.code, slot: { id, ...secretOf(passkey(3)) } });
    expect(made.name).toBe("New phone");
    expect(store.slots()).toHaveLength(1);
    expect(verifies(store.publicLine("web"), await signs(store, "web", passkey(3)))).toBe(true);
    expect((await failure(store.open("web", passphrase("a long passphrase")))).code).toBe("no-slot");
  });

  test("check names the slot that opened the vault", async () => {
    const store = await ready();
    await addSlot(store, passphrase("a long passphrase"), passkey(7), "Backup");
    expect((await store.check(passphrase("a long passphrase"))).name).toBe("Backup");
    expect((await failure(store.check(passphrase("wrong passphrase!")))).code).toBe("wrong-unlock");
  });
});

describe("slots of a type that this release does not know", () => {
  const future = {
    id: "sfuture",
    type: "future",
    name: "Phone",
    salt: "AAAA",
    wrapped: { iv: "a", ct: "b" },
    extra: 1,
  };

  /** Writes the slot list of the file as a later release could. */
  async function withSlots(slots: (slots: unknown[]) => unknown[]): Promise<void> {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { slots: unknown[] };
    parsed.slots = slots(parsed.slots);
    await writeFile(file, JSON.stringify(parsed));
  }

  test("a slot of an unknown type is kept unchanged across a write, and listed apart", async () => {
    const store = await ready();
    await store.create("web");
    await withSlots((slots) => [...slots, future]);

    const reread = newStore();
    expect(reread.slots().map((slot) => slot.id)).toHaveLength(1);
    expect(reread.otherSlots()).toEqual([{ id: "sfuture", name: "Phone" }]);
    await reread.create("db");
    await signs(reread, "web", passkey(7));

    const saved = JSON.parse(await readFile(file, "utf8")) as { slots: unknown[] };
    expect(saved.slots).toContainEqual(future);
  });

  test("a vault with only unknown slots is set up, and setup refuses to overwrite it", async () => {
    const store = await ready();
    await store.create("web");
    await withSlots(() => [future]);

    const reread = newStore();
    expect(reread.isSetUp()).toBe(true);
    const { id } = reread.beginSlot("prf", "Pixel");
    const refused = reread.setup({ slot: { id, ...secretOf(passkey(8)) }, recoveryPublicKey: recovery.publicKey });
    expect((await failure(refused)).code).toBe("already-set-up");
    expect((await failure(reread.open("web", passkey(7)))).code).toBe("no-slot");
  });

  test("unknown slots count toward the limit, can be removed, and go with a rotation or a recovery", async () => {
    await ready();
    await withSlots((slots) => [
      ...slots,
      ...Array.from({ length: 9 }, (_unused, index) => ({ ...future, id: `sf${index}` })),
    ]);
    const reread = newStore();
    expect((await failure(addSlot(reread, passphrase("a long passphrase"), passkey(7)))).message).toBe(
      "too many unlock slots",
    );

    await reread.removeSlot("sf0", passkey(7));
    expect(reread.otherSlots()).toHaveLength(8);
    await reread.rotate(passkey(7));
    expect(reread.otherSlots()).toEqual([]);

    await withSlots((slots) => [...slots, future]);
    const again = newStore();
    const { id } = again.beginSlot("prf", "New");
    await again.recover({ code: recovery.code, slot: { id, ...secretOf(passkey(9)) } });
    expect(again.otherSlots()).toEqual([]);
  });
});

describe("device slots", () => {
  const deviceSecret = (fill: number, length = 32) => new Uint8Array(length).fill(fill);

  /** Adds the device slot "Phone" with the secret of `fill`, opened with the passkey `cred7`, and gives its unlock. */
  async function addDevice(store: SshVaultStore, fill = 9) {
    const { id } = store.beginSlot("device", "Phone");
    const made = await store.addSlot({ slot: { id, secret: deviceSecret(fill) }, unlock: passkey(7) });
    return { method: "device", secret: deviceSecret(fill), slotId: made.id } satisfies UnlockSecret;
  }

  test("a device slot opens the vault by its slot id, after a read of the file too", async () => {
    const store = await ready();
    const { publicLine } = await store.create("web");
    const device = await addDevice(store);
    expect(verifies(publicLine, await signs(store, "web", device))).toBe(true);

    const reread = newStore();
    expect(reread.slots().find((slot) => slot.id === device.slotId)).toEqual({
      id: device.slotId,
      type: "device",
      name: "Phone",
      addedAt: "2026-12-14T10:00:00.000Z",
      lastUsedAt: "2026-12-14T10:00:00.000Z",
    });
    expect(reread.otherSlots()).toEqual([]);
    expect(verifies(publicLine, await signs(reread, "web", device))).toBe(true);
  });

  test("a device secret of 31 or 33 bytes is refused, and so is a credential id", async () => {
    const store = await ready();

    for (const length of [31, 33]) {
      const { id } = store.beginSlot("device", "Phone");
      const refused = store.addSlot({ slot: { id, secret: deviceSecret(9, length) }, unlock: passkey(7) });
      expect((await failure(refused)).code).toBe("slot-refused");
    }

    const { id } = store.beginSlot("device", "Phone");
    const withCredential = store.addSlot({
      slot: { id, secret: deviceSecret(9), credentialId: "cred9" },
      unlock: passkey(7),
    });
    expect((await failure(withCredential)).code).toBe("slot-refused");
    expect(store.slots()).toHaveLength(1);
  });

  test("an unlock opens a device slot only with the device method, its slot id and its secret", async () => {
    const store = await ready();
    await store.create("web");
    const device = await addDevice(store);
    const passkeySlot = store.slots().find((slot) => slot.type === "prf")?.id;

    const asPasskey = { method: "prf", secret: device.secret, credentialId: device.slotId } satisfies UnlockSecret;
    expect((await failure(store.open("web", asPasskey))).code).toBe("no-slot");
    const atPasskeySlot = { ...device, secret: passkey(7).secret, slotId: passkeySlot };
    expect((await failure(store.open("web", atPasskeySlot))).code).toBe("no-slot");
    expect((await failure(store.open("web", { ...device, slotId: undefined }))).code).toBe("no-slot");
    expect((await failure(store.open("web", { ...device, secret: deviceSecret(8) }))).code).toBe("wrong-unlock");
  });
});
