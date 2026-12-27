// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import { AppShell } from "../../shared/appshell";
import { fakeBridge } from "../../../../test/fakebridge";
import ThisPhoneCardHarness from "./ThisPhoneCardHarness.svelte";

const ADD = {
  id: "c1",
  op: "device-add",
  device: { kid: "d-1", name: "Phone" },
  nodes: ["box"],
  hosts: { h1: "box" },
  nonce: "n",
  exp: 9_999_999_999,
  createdAt: 1,
  by: "owner",
  state: "pending",
  perNode: {},
  shortFingerprint: "abcd 1234 ef56 7890",
};
const PENDING = { joined: true, push: true, keyStore: "tee", sudoSigner: false, sudoPending: true, kid: "d-1" };
const SIGNER = { ...PENDING, sudoSigner: true, sudoPending: false };
let authentik: boolean;
let changes: unknown[];
let missing: unknown[];
let calls: string[];
const open: Array<() => void> = [];

beforeEach(() => {
  authentik = true;
  changes = [ADD];
  missing = [];
  calls = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)}`);
    const answers: Record<string, unknown> = {
      "/api/sudo/devices": { devices: [], changes, missing, nodes: { h1: { authentik, devices: 0, node: "box" } } },
      "/api/push/test": { sent: 1, failed: 0 },
      "/api/hosts": [{ id: "h1", name: "Box", status: "ok" }],
    };
    const body = answers[String(url)] ?? {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show(answers: Parameters<typeof fakeBridge>[0], canAdmin = true) {
  const bridge = fakeBridge(answers);
  const target = document.createElement("div");
  document.body.append(target);
  const props = { client: createQueryClient(), shell: new AppShell(bridge.port), canAdmin };
  const mounted = mount(ThisPhoneCardHarness, { target, props });
  open.push(() => unmount(mounted));
  flushSync();
  return bridge;
}

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label);

test("a pending add of this phone has one button that approves it with authentik in Chrome", async () => {
  const bridge = show({ phone: { ok: true, value: PENDING }, browserStep: { ok: true, value: "done" } });
  await vi.waitFor(() => expect(button("Approve with authentik")).toBeDefined());
  expect(document.querySelector("[data-fingerprint]")?.textContent).toBe("abcd 1234 ef56 7890");
  expect(document.body.textContent).not.toContain("Access requests");
  button("Approve with authentik")!.click();
  await vi.waitFor(() =>
    expect(bridge.sent.find((message) => message.type === "browserStep")).toMatchObject({ path: "/sudo/open/c1" }),
  );
});

test("a signer phone that a node misses offers to add itself to that node", async () => {
  changes = [];
  missing = [{ kid: "d-1", hosts: ["h1"], unapprovable: [] }];
  show({ phone: { ok: true, value: SIGNER } });
  await vi.waitFor(() => expect(button("Add to Box")).toBeDefined());
  expect(document.querySelector("[data-sudo-missing]")?.textContent).toBe("Box does not trust this phone yet.");
  button("Add to Box")!.click();
  await vi.waitFor(() => expect(calls).toContain("POST /api/sudo/devices/d-1/catch-up"));
});

test("a signer phone with a pending catch-up add shows its approval step", async () => {
  show({ phone: { ok: true, value: SIGNER } });
  await vi.waitFor(() => expect(button("Approve with authentik")).toBeDefined());
  expect(document.body.textContent).toContain("This phone approves sudo commands too");
});

test("a signer phone that no node misses shows no add button", async () => {
  changes = [];
  show({ phone: { ok: true, value: SIGNER } });
  await vi.waitFor(() => expect(calls).toContain("GET /api/sudo/devices"));
  expect(document.querySelector("[data-sudo-missing]")).toBeNull();
  expect(document.querySelectorAll("button").length).toBeGreaterThan(0);
});

test("without authentik on the nodes, the add goes to Access requests for a trusted phone", async () => {
  authentik = false;
  show({ phone: { ok: true, value: PENDING } });
  await vi.waitFor(() => expect(document.querySelector('[data-sudo-step="phone"]')).not.toBeNull());
  expect(button("Approve with authentik")).toBeUndefined();
});

test("an admin whose phone has notifications on can send a test notification", async () => {
  show({ phone: { ok: true, value: SIGNER } });
  await vi.waitFor(() => expect(button("Send a test notification")).toBeDefined());
  button("Send a test notification")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Sent to 1 device of yours."));
  expect(calls).toContain("POST /api/push/test");
});

test("there is no test button with notifications off, or for a user who is not an admin", async () => {
  show({ phone: { ok: true, value: { ...SIGNER, push: false } } });
  show({ phone: { ok: true, value: SIGNER } }, false);
  await vi.waitFor(() => expect(document.querySelectorAll('[data-slot="switch"]')).toHaveLength(2));
  expect(button("Send a test notification")).toBeUndefined();
});
