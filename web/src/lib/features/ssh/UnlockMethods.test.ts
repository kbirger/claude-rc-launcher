// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import type { PendingPhone, SshStatus, UnlockSlotType } from "./api";
import UnlockMethodsHarness from "./UnlockMethodsHarness.svelte";

const prf = vi.hoisted(() => ({ registerPasskey: vi.fn(), unlockWithPasskey: vi.fn(), unlockWithAnyPasskey: vi.fn() }));
vi.mock("./prf", async (importActual) => ({ ...(await importActual<typeof import("./prf")>()), ...prf }));

type Call = { method: string; url: string; body: unknown };
const slot = (id: string, type: UnlockSlotType, name: string, credentialId?: string) => ({
  id,
  type,
  name,
  addedAt: "2026-12-01T00:00:00.000Z",
  ...(credentialId ? { credentialId } : {}),
});
const PHONE = slot("p1", "prf", "iPhone", "c1");
const PASSPHRASE = slot("w1", "passphrase", "Passphrase");
const status = (slots: ReturnType<typeof slot>[]): SshStatus => ({
  setUp: true,
  vaultVersion: 2,
  slots,
  pendingRewrap: [],
  nodes: [],
});
const PASS = "correct horse battery";

let calls: Call[];
const open: Array<() => void> = [];

/** The phones that `GET /api/ssh/unlock` lists as waiting. */
let waiting: PendingPhone[];

beforeEach(() => {
  calls = [];
  waiting = [];
  prf.registerPasskey.mockReset();
  prf.unlockWithPasskey.mockReset();
  prf.unlockWithAnyPasskey.mockReset();
  prf.unlockWithAnyPasskey.mockResolvedValue({ credentialId: "c1", secret: "b2xk" });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(url);
    calls.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const body = path.endsWith("/unlock/slots/begin")
      ? { id: "s9", salt: "c2FsdA" }
      : path === "/api/ssh/unlock"
        ? {
            slots: [{ id: "p1", type: "prf", credentialId: "c1", salt: "cDE" }],
            legacyKeys: [],
            pendingPhones: waiting,
          }
        : { slots: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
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
  const mounted = mount(UnlockMethodsHarness, { target, props: { client: createQueryClient(), status: value } });
  open.push(() => unmount(mounted));
  flushSync();
}

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label,
  );

const press = (label: string) => {
  const found = button(label);
  if (!found) throw new Error(`no button ${label}`);
  found.click();
  flushSync();
};

const waitText = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));
const posts = (suffix: string) => calls.filter((call) => call.method !== "GET" && call.url.endsWith(suffix));

const typeInto = (selector: string, text: string, index = 0) => {
  const field = document.querySelectorAll<HTMLInputElement>(selector)[index]!;
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
};

test("each slot has a row, with a passkey check for a passkey, and the last slot cannot be removed", () => {
  show(status([PHONE]));
  const rows = document.querySelectorAll("[data-slot-row]");
  expect([...rows].map((row) => row.getAttribute("data-slot-row"))).toEqual(["p1"]);
  expect(rows[0]!.textContent).toContain("iPhone");
  expect(rows[0]!.textContent).toContain("Passkey");
  expect(button("Check my passkey")).toBeDefined();
  expect(button("Remove iPhone")!.disabled).toBe(true);
  expect(button("Add passphrase")).toBeDefined();
});

test("a phone app slot is listed as a phone app, with no passkey check", () => {
  show(status([PHONE, slot("d1", "device", "Pixel app")]));
  const row = document.querySelector('[data-slot-row="d1"]');
  expect(row?.textContent).toContain("Pixel app");
  expect(row?.textContent).toContain("Phone app");
  expect(row?.textContent).not.toContain("Passphrase");
  expect(row?.textContent).not.toContain("Check my passkey");
});

test("a waiting phone shows its code, and Confirm adds it with a passkey tap", async () => {
  waiting = [{ id: "s5", name: "Pixel app", code: "042917", expiresAt: "2026-12-15T10:10:00.000Z" }];
  show(status([PHONE]));
  await vi.waitFor(() => expect(document.querySelector('[data-phone-row="s5"]')?.textContent).toContain("042917"));
  press("Confirm Pixel app");
  await waitText("Check that Pixel app shows the code 042917");
  press("Cancel");
  expect(posts("/confirm")).toEqual([]);

  press("Confirm Pixel app");
  press("Add the phone");
  await waitText("Pixel app is added.");
  expect(posts("/confirm")).toEqual([
    {
      method: "POST",
      url: "/api/ssh/unlock/slots/s5/confirm",
      body: { unlock: { method: "prf", secret: "b2xk", credentialId: "c1" } },
    },
  ]);
});

test("the last passkey or passphrase cannot be removed while a phone app stays", () => {
  show(status([PASSPHRASE, slot("d1", "device", "Pixel app")]));
  expect(button("Remove Passphrase")!.disabled).toBe(true);
  expect(button("Remove Pixel app")!.disabled).toBe(false);
});

test("a new passkey takes a tap to make it and a tap with an existing passkey to add it", async () => {
  prf.registerPasskey.mockResolvedValue({ credentialId: "c2", prf: true, proved: true, secret: "bmV3" });
  show(status([PHONE]));
  press("Add passkey");
  await waitText("Now confirm with an unlock method that you have");
  expect(prf.registerPasskey).toHaveBeenCalledWith({ salt: "c2FsdA" });
  expect(posts("/unlock/slots")).toEqual([]);
  press("Confirm");
  await waitText("The passkey is added.");
  expect(prf.unlockWithAnyPasskey).toHaveBeenCalledWith([{ credentialId: "c1", salt: "cDE" }]);
  expect(posts("/unlock/slots")[0]!.body).toEqual({
    id: "s9",
    secret: "bmV3",
    credentialId: "c2",
    unlock: { method: "prf", secret: "b2xk", credentialId: "c1" },
  });
});

test("a new passkey without a secret at creation waits for a test tap", async () => {
  prf.registerPasskey.mockResolvedValue({ credentialId: "c2", prf: true, proved: false });
  prf.unlockWithPasskey.mockResolvedValue("bmV3");
  show(status([PHONE]));
  press("Add passkey");
  await waitText("Passkey created. Tap to test it.");
  press("Test your passkey");
  await waitText("Now confirm");
  expect(prf.unlockWithPasskey).toHaveBeenCalledWith("c2", "c2FsdA");
});

test("a passphrase is added with a passkey tap, and two that differ are refused", async () => {
  show(status([PHONE]));
  press("Add passphrase");
  typeInto("input[autocomplete=new-password]", PASS, 0);
  typeInto("input[autocomplete=new-password]", "other", 1);
  press("Add passphrase");
  await waitText("The two passphrases differ.");
  expect(posts("/unlock/slots")).toEqual([]);
  typeInto("input[autocomplete=new-password]", PASS, 0);
  typeInto("input[autocomplete=new-password]", PASS, 1);
  press("Add passphrase");
  await waitText("The passphrase is added.");
  expect(posts("/unlock/slots")[0]!.body).toMatchObject({
    id: "s9",
    secret: Buffer.from(PASS).toString("base64url"),
    unlock: { method: "prf", credentialId: "c1" },
  });
});

test("a remove asks for another slot: the passphrase for the passkey, and nothing is sent on cancel", async () => {
  show(status([PHONE, PASSPHRASE]));
  expect(button("Add passphrase")).toBeUndefined();
  press("Remove iPhone");
  await waitText("Remove iPhone? Confirm with another unlock method.");
  expect(document.body.textContent).not.toContain("Confirm with a passkey");
  press("Cancel");
  expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
  press("Remove iPhone");
  typeInto("input[type=password]", PASS);
  [...document.querySelectorAll<HTMLButtonElement>("button")]
    .filter((item) => item.textContent?.trim() === "Remove")
    .at(-1)!
    .click();
  flushSync();
  await waitText("iPhone is removed.");
  const removed = calls.find((call) => call.method === "DELETE")!;
  expect(removed.url).toBe("/api/ssh/unlock/slots/p1");
  expect(removed.body).toEqual({ unlock: { method: "passphrase", secret: Buffer.from(PASS).toString("base64url") } });
  expect(prf.unlockWithAnyPasskey).not.toHaveBeenCalled();
});
