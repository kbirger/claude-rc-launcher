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
let authentik: boolean;
const open: Array<() => void> = [];

beforeEach(() => {
  authentik = true;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    const body =
      String(url) === "/api/sudo/devices"
        ? { devices: [], changes: [ADD], nodes: { h1: { authentik, devices: 0, node: "box" } } }
        : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show(answers: Parameters<typeof fakeBridge>[0]) {
  const bridge = fakeBridge(answers);
  const target = document.createElement("div");
  document.body.append(target);
  const props = { client: createQueryClient(), shell: new AppShell(bridge.port) };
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

test("without authentik on the nodes, the add goes to Access requests for a trusted phone", async () => {
  authentik = false;
  show({ phone: { ok: true, value: PENDING } });
  await vi.waitFor(() => expect(document.querySelector('[data-sudo-step="phone"]')).not.toBeNull());
  expect(button("Approve with authentik")).toBeUndefined();
});
