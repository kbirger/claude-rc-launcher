import { describe, expect, test } from "bun:test";
import { PendingPhones } from "../../../src/ssh/hub/PendingPhones";
import type { UnlockSecret } from "../../../src/ssh/hub/SshKeyStore";
import { SshUnlockService } from "../../../src/ssh/hub/SshUnlockService";
import { TargetError } from "../../../src/ssh/TargetStore";
import { memoryKeys, vaultKeys } from "../vaultkeys";

const passphrase = {
  method: "passphrase",
  secret: new TextEncoder().encode("a long passphrase"),
} satisfies UnlockSecret;
const wrong = { ...passphrase, secret: new TextEncoder().encode("another passphrase") };
const deviceSecret = () => new Uint8Array(32).fill(6);

async function service(keys?: Awaited<ReturnType<typeof vaultKeys>>["keys"]) {
  const used = keys ?? (await vaultKeys(passphrase)).keys;
  const phones = new PendingPhones();
  const lines: string[] = [];
  const unlock = new SshUnlockService({
    keys: used,
    grants: { endWhere: () => [] },
    phones,
    audit: (line) => lines.push(line),
  });
  return { unlock, phones, keys: used, lines };
}

/** The error that `promise` rejects with, or undefined. */
const refusal = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

async function statusOf(work: () => unknown): Promise<number | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(TargetError);
    return (error as TargetError).status;
  }
}

describe("phones that join the vault", () => {
  test("a confirmed phone opens the vault with its secret, and its copy of the secret is zeroed", async () => {
    const { unlock, phones, keys, lines } = await service();
    await keys.create("web");
    const { id, code } = unlock.pendPhone(" Pixel ", deviceSecret(), "ann");
    expect(unlock.unlockInfo().pendingPhones).toMatchObject([{ id, name: "Pixel", code }]);
    const kept = phones.secretOf(id);

    const made = await unlock.confirmPhone(id, passphrase, "ann");
    expect(made).toMatchObject({ id, type: "device", name: "Pixel" });
    expect(kept).toEqual(new Uint8Array(32));
    expect(unlock.unlockInfo().pendingPhones).toEqual([]);
    const opened = await keys.open("web", { method: "device", secret: deviceSecret(), slotId: id });
    opened.destroy();
    expect(lines).toEqual([
      `audit ssh slot pending user=ann slot=${id} type=device name=Pixel`,
      `audit ssh slot added user=ann slot=${id} type=device name=Pixel`,
    ]);
  });

  test("a wrong unlock leaves no slot and keeps the phone waiting", async () => {
    const { unlock, keys } = await service();
    const { id } = unlock.pendPhone("Pixel", deviceSecret(), "ann");
    expect(await refusal(unlock.confirmPhone(id, wrong, "ann"))).toMatchObject({ code: "wrong-unlock" });
    expect(keys.slots()).toHaveLength(1);
    expect(unlock.unlockInfo().pendingPhones.map((phone) => phone.id)).toEqual([id]);
    await unlock.confirmPhone(id, passphrase, "ann");
    expect(keys.slots()).toHaveLength(2);
  });

  test("a fourth phone, a short secret, an unknown id and a hub that is not set up are refused", async () => {
    const { unlock } = await service();
    for (const name of ["one", "two", "three"]) unlock.pendPhone(name, deviceSecret(), "ann");
    expect(await statusOf(() => unlock.pendPhone("four", deviceSecret(), "ann"))).toBe(409);
    expect(await statusOf(() => unlock.confirmPhone("nope", passphrase, "ann"))).toBe(404);

    const fresh = await service();
    expect(await statusOf(() => fresh.unlock.pendPhone("Pixel", new Uint8Array(31), "ann"))).toBe(400);
    const empty = await service(memoryKeys());
    expect(await statusOf(() => empty.unlock.pendPhone("Pixel", deviceSecret(), "ann"))).toBe(409);
  });

  test("the last passkey or passphrase cannot go while a phone stays", async () => {
    const { unlock, keys } = await service();
    const first = keys.slots()[0]?.id ?? "";
    const { id } = unlock.pendPhone("Pixel", deviceSecret(), "ann");
    await unlock.confirmPhone(id, passphrase, "ann");
    const phone = { method: "device", secret: deviceSecret(), slotId: id } satisfies UnlockSecret;
    expect(await refusal(unlock.removeSlot(first, phone, "ann"))).toMatchObject({ code: "last-slot" });
    await unlock.removeSlot(id, passphrase, "ann");
    expect(keys.slots().map((slot) => slot.id)).toEqual([first]);
  });
});
