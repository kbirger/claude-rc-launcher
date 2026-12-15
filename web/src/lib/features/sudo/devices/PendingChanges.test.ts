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
  hosts: { box: "h1", nas: "h2" },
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
let requests: unknown[];
let calls: string[];
const open: Array<() => void> = [];

beforeEach(() => {
  calls = [];
  changes = [CHANGE];
  requests = [
    {
      id: "c1",
      nodeId: "",
      requestId: "c1",
      instanceId: "",
      createdAt: 1,
      expiresAt: 2,
      link: "https://auth.example/x",
      nonce: "n",
      deviceOnly: false,
    },
  ];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    calls.push(`${init?.method ?? "GET"} ${path}`);
    const json = { headers: { "content-type": "application/json" } };
    if (path === "/api/sudo/devices" && (init?.method ?? "GET") === "GET")
      return new Response(JSON.stringify({ devices: [], changes, nodes: {} }), { status: 200, ...json });
    if (path === "/api/sudo/requests") return new Response(JSON.stringify(requests), { status: 200, ...json });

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

test("Open goes to authentik with the link of the change", async () => {
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-change] a")).not.toBeNull());
  const link = document.querySelector("[data-change] a")!;
  expect(link.getAttribute("href")).toBe("https://auth.example/x");
  expect(link.getAttribute("target")).toBe("_blank");
});

test("a hub without authentik shows no Open and says to approve on the phone", async () => {
  requests = [];
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-change]")).not.toBeNull());
  expect(document.querySelector("[data-change] a")).toBeNull();
  expect(text()).toContain("Approve on your phone");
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
