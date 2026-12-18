// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import type { DeviceChange } from "./api";
import PendingChangesHarness from "./PendingChangesHarness.svelte";

const CHANGE: DeviceChange = {
  id: "c1",
  op: "device-add",
  device: {
    kid: "d-1",
    name: "Pixel",
    approver: "owner",
    key: JSON.parse(`{"crv":"P-256","kty":"EC","x":"a","y":"b"}`),
  },
  nodes: ["box", "nas"],
  hosts: { h1: "box", h2: "nas" },
  nonce: "n",
  exp: 9_999_999_999,
  createdAt: 5,
  by: "owner",
  state: "pending",
  perNode: {},
  fingerprint: "abcd1234ef567890aa",
  shortFingerprint: "abcd 1234 ef56 7890",
};
let changes: DeviceChange[];
let nodes: Record<string, unknown>;
let calls: string[];
let hostList: { id: string; name: string; status: string }[] | undefined;
const open: Array<() => void> = [];

beforeEach(() => {
  calls = [];
  hostList = undefined;
  changes = [CHANGE];
  nodes = { h1: { authentik: true, devices: 0, node: "box" }, h2: { authentik: false, devices: 1, node: "nas" } };
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    calls.push(`${init?.method ?? "GET"} ${path}`);
    const json = { headers: { "content-type": "application/json" } };
    if (path === "/api/sudo/devices" && (init?.method ?? "GET") === "GET")
      return new Response(JSON.stringify({ devices: [], changes, nodes }), { status: 200, ...json });

    if (path === "/api/hosts" && hostList) return new Response(JSON.stringify(hostList), { status: 200, ...json });

    if (path === "/api/sudo/devices/changes/c1/deny") {
      changes = [];
      return new Response(null, { status: 204 });
    }

    return new Response("{}", { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show() {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(PendingChangesHarness, { target, props: { client: createQueryClient() } });
  open.push(() => unmount(mounted));
  flushSync();
}

const text = () => document.body.textContent!;

test("a pending add has its own heading, the warning, the big fingerprint and the nodes", async () => {
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-change]")).not.toBeNull());
  expect(text()).toContain("Device change");
  expect(text()).toContain("This lets the device approve every sudo command on these nodes");
  expect(document.querySelector("[data-fingerprint]")?.textContent).toBe("abcd 1234 ef56 7890");
  expect(text()).toContain("box");
  expect(text()).toContain("nas");
});

test("the nodes show the display names of their hosts, which the owner can change", async () => {
  hostList = [{ id: "h1", name: "kirstation4", status: "ok" }];
  show();
  await vi.waitFor(() => expect(text()).toContain("Nodes: kirstation4, nas"));
});

test("when a node of the change has authentik, Open goes to the hub page that sends to authentik", async () => {
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-change] a")).not.toBeNull());
  const link = document.querySelector("[data-change] a")!;
  expect(link.getAttribute("href")).toBe("/sudo/open/c1");
  expect(link.getAttribute("target")).toBe("_blank");
});

test("when no node of the change has authentik, there is no Open and a trusted phone approves", async () => {
  nodes = { h1: { authentik: false, devices: 1, node: "box" }, h2: null };
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-change]")).not.toBeNull());
  expect(document.querySelector("[data-change] a")).toBeNull();
  expect(text()).toContain("Approve on a phone that already approves sudo");
});

test("Deny calls the route and the change goes away", async () => {
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-change]")).not.toBeNull());
  [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((item) => item.textContent?.trim() === "Deny")!
    .click();
  await vi.waitFor(() => expect(document.querySelector("[data-change]")).toBeNull());
  expect(calls).toContain("POST /api/sudo/devices/changes/c1/deny");
});

test("a finished change is not listed", async () => {
  changes = [{ ...CHANGE, state: "approved" }];
  show();
  await vi.waitFor(() => expect(calls).toContain("GET /api/sudo/devices"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(document.querySelector("[data-change]")).toBeNull();
});
