// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import type { SshStatus } from "./api";
import MigrationBannerHarness from "./MigrationBannerHarness.svelte";

const prf = vi.hoisted(() => ({ unlockWithPasskey: vi.fn() }));
vi.mock("./prf", async (importActual) => ({ ...(await importActual<typeof import("./prf")>()), ...prf }));

type Call = { method: string; url: string; body: unknown };
const PASSKEY_HUB: SshStatus = {
  setUp: true,
  vaultVersion: 1,
  method: "prf",
  credentialId: "c1",
  slots: [],
  pendingRewrap: [],
  nodes: [],
};
const PASSPHRASE_HUB: SshStatus = { ...PASSKEY_HUB, method: "passphrase", credentialId: undefined };
const OLD = "correct horse battery";
const b64 = (text: string) => Buffer.from(text).toString("base64url");

let calls: Call[];
let migrateStatus: number;
const open: Array<() => void> = [];

beforeEach(() => {
  calls = [];
  migrateStatus = 200;
  prf.unlockWithPasskey.mockReset();
  prf.unlockWithPasskey.mockImplementation((_credential: string, salt: string) => Promise.resolve(`secret-${salt}`));
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(url);
    calls.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const [status, body] = path.endsWith("/unlock/slots/begin")
      ? [200, { id: "s1", salt: "new" }]
      : path === "/api/ssh/unlock"
        ? [
            200,
            {
              slots: [],
              legacyKeys: [
                { key: "nas", salt: "k1" },
                { key: "provisioner:nas", salt: "k2" },
              ],
            },
          ]
        : path.endsWith("/unlock/migrate")
          ? [migrateStatus, migrateStatus === 200 ? { slot: { id: "s1" } } : { error: "wrong recovery code" }]
          : [200, {}];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const helper of open.splice(0)) helper();
  document.body.innerHTML = "";
});

function show(value: SshStatus) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(MigrationBannerHarness, { target, props: { client: createQueryClient(), status: value } });
  open.push(() => unmount(mounted));
  flushSync();
}

const press = (label: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button ${label}`);
  found.click();
  flushSync();
};

const waitText = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));
const migrations = () => calls.filter((call) => call.url === "/api/ssh/unlock/migrate");

const typeInto = (selector: string, text: string) => {
  const field = document.querySelector<HTMLInputElement>(selector)!;
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
};

test("a passkey hub taps once for each old key, then once for the new slot, and moves", async () => {
  show(PASSKEY_HUB);
  press("Move the keys");
  press("Continue");
  await waitText("Tap 1 of 2");
  press("Tap the passkey");
  await waitText("Tap 2 of 2");
  press("Tap the passkey");
  await waitText("One more tap");
  expect(migrations()).toEqual([]);
  press("Move the keys");
  await waitText("The keys are in the vault.");
  expect(prf.unlockWithPasskey.mock.calls).toEqual([
    ["c1", "k1"],
    ["c1", "k2"],
    ["c1", "new"],
  ]);
  expect(migrations()[0]!.body).toEqual({
    secrets: { nas: "secret-k1", "provisioner:nas": "secret-k2" },
    id: "s1",
    secret: "secret-new",
    credentialId: "c1",
  });
});

test("the recovery code moves a passkey hub with one tap, and a wrong code says so", async () => {
  migrateStatus = 403;
  show(PASSKEY_HUB);
  press("Move the keys");
  document.querySelector<HTMLButtonElement>('[role="radio"][data-value="code"]')!.click();
  flushSync();
  typeInto("input[type=text]", " ABCD-EFGH ");
  press("Continue");
  await waitText("The recovery code does not belong to this hub.");
  migrateStatus = 200;
  press("Continue");
  await waitText("The keys are in the vault.");
  expect(migrations().at(-1)!.body).toEqual({ code: "ABCD-EFGH", id: "s1", secret: "secret-new", credentialId: "c1" });
  expect(prf.unlockWithPasskey).toHaveBeenCalledTimes(2);
});

test("a passphrase hub moves with the old passphrase, which also becomes the slot", async () => {
  show(PASSPHRASE_HUB);
  press("Move the keys");
  typeInto("input[autocomplete=current-password]", OLD);
  press("Continue");
  await waitText("The keys are in the vault.");
  expect(migrations()[0]!.body).toEqual({ passphrase: b64(OLD), id: "s1", secret: b64(OLD) });
  expect(prf.unlockWithPasskey).not.toHaveBeenCalled();
});

test("a short old passphrase needs a new one for the vault", async () => {
  show(PASSPHRASE_HUB);
  press("Move the keys");
  typeInto("input[autocomplete=current-password]", "abcd");
  press("Continue");
  await waitText("The passphrase needs at least 12 characters.");
  expect(migrations()).toEqual([]);
  typeInto("input[autocomplete=current-password]", "abcd");
  typeInto("input[autocomplete=new-password]", OLD);
  press("Continue");
  await waitText("The keys are in the vault.");
  expect(migrations()[0]!.body).toEqual({ passphrase: b64("abcd"), id: "s1", secret: b64(OLD) });
});
