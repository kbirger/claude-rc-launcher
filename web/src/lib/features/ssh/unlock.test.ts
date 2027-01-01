import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fakeBridge } from "../../../../test/fakebridge";
import type { SshStatus } from "./api";
import { PASSKEY_USE_IN_APP } from "./prf";
import { makeUnlock, unlockWays } from "./unlock";

const prf = vi.hoisted(() => ({ unlockWithAnyPasskey: vi.fn(), unlockWithPasskey: vi.fn() }));
vi.mock("./prf", async (importActual) => ({ ...(await importActual<typeof import("./prf")>()), ...prf }));

const slot = (id: string, type: "prf" | "passphrase", credentialId?: string) => ({
  id,
  type,
  name: id,
  addedAt: "2026-12-14T00:00:00.000Z",
  ...(credentialId ? { credentialId } : {}),
});
const VAULT: SshStatus = {
  setUp: true,
  vaultVersion: 2,
  slots: [slot("p1", "prf", "c1"), slot("p2", "prf", "c2"), slot("w1", "passphrase")],
  pendingRewrap: [],
  nodes: [],
};
const salts = {
  slots: [
    { id: "p1", type: "prf", credentialId: "c1", salt: "s1" },
    { id: "p2", type: "prf", credentialId: "c2", salt: "s2" },
    { id: "w1", type: "passphrase", salt: "s3" },
  ],
  legacyKeys: [],
};
const noSaltCall = () => Promise.reject(new Error("no salt here"));

beforeEach(() => {
  prf.unlockWithAnyPasskey.mockReset();
  prf.unlockWithPasskey.mockReset();
  prf.unlockWithAnyPasskey.mockResolvedValue({ credentialId: "c2", secret: "c2VjcmV0" });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(salts), { status: 200 }));
});
afterEach(() => vi.unstubAllGlobals());

test("unlockWays reads the slots of a vault, without the slot that goes", () => {
  expect(unlockWays(VAULT)).toEqual({ passkey: true, passphrase: true });
  expect(unlockWays(VAULT, "w1")).toEqual({ passkey: true, passphrase: false });
  expect(unlockWays({ ...VAULT, slots: [slot("p1", "prf", "c1")] }, "p1")).toEqual({
    passkey: false,
    passphrase: false,
  });
  expect(unlockWays({ setUp: true, method: "passphrase", pendingRewrap: [], nodes: [] })).toEqual({
    passkey: false,
    passphrase: true,
  });
});

test("a vault takes a typed passphrase, else one tap with any passkey, named in the unlock", async () => {
  expect(await makeUnlock(VAULT, "correct horse battery", noSaltCall)).toEqual({
    method: "passphrase",
    secret: Buffer.from("correct horse battery").toString("base64url"),
  });
  expect(await makeUnlock(VAULT, "", noSaltCall)).toEqual({ method: "prf", secret: "c2VjcmV0", credentialId: "c2" });
  expect(prf.unlockWithAnyPasskey).toHaveBeenCalledWith([
    { credentialId: "c1", salt: "s1" },
    { credentialId: "c2", salt: "s2" },
  ]);
});

test("the removal of a passkey leaves it out of the tap", async () => {
  await makeUnlock(VAULT, "", noSaltCall, "p2");
  expect(prf.unlockWithAnyPasskey).toHaveBeenCalledWith([{ credentialId: "c1", salt: "s1" }]);
});

test("a vault with only a passphrase asks for it, and one with no other slot says so", async () => {
  const onlyPassphrase = { ...VAULT, slots: [slot("w1", "passphrase")] };
  expect((await makeUnlock(onlyPassphrase, "", noSaltCall).catch((error) => error)).message).toBe(
    "Type the passphrase.",
  );
  expect((await makeUnlock(onlyPassphrase, "", noSaltCall, "w1").catch((error) => error)).message).toBe(
    "No other unlock method is set up.",
  );
});

test("inside the app shell no passkey is offered or asked, and the passphrase still works", async () => {
  const remove = fakeBridge().install();

  try {
    expect(unlockWays(VAULT)).toEqual({ passkey: false, passphrase: true });
    expect((await makeUnlock(VAULT, "correct horse battery", noSaltCall)).method).toBe("passphrase");
    await expect(makeUnlock(VAULT, "", noSaltCall)).rejects.toThrow("Type the passphrase.");
    await expect(makeUnlock(VAULT, "", noSaltCall, "w1")).rejects.toThrow(PASSKEY_USE_IN_APP);
    expect(prf.unlockWithAnyPasskey).not.toHaveBeenCalled();
  } finally {
    remove();
  }
});

test("a hub on keys.json taps the passkey with the salt of the key", async () => {
  prf.unlockWithPasskey.mockResolvedValue("a2V5");
  const legacy: SshStatus = { setUp: true, method: "prf", credentialId: "c1", pendingRewrap: [], nodes: [] };
  const unlock = await makeUnlock(legacy, "", () => Promise.resolve({ salt: "key-salt" }));
  expect(unlock).toEqual({ method: "prf", secret: "a2V5" });
  expect(prf.unlockWithPasskey).toHaveBeenCalledWith("c1", "key-salt");
});
