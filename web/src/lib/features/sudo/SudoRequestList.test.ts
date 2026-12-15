// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import type { SudoRequest } from "./api";
import SudoRequestListHarness from "./SudoRequestListHarness.svelte";

const LINK = "https://auth.example/application/o/authorize/?client_id=sudo&code_challenge=abc";
const NOW = Date.now();
const REQUEST: SudoRequest = {
  id: "s1",
  nodeId: "node1",
  requestId: "r1",
  instanceId: "inst1",
  reason: "install the package",
  createdAt: NOW,
  expiresAt: NOW + 4 * 60_000 + 30_000,
  link: LINK,
  nonce: "bm9uY2U",
  deviceOnly: false,
};

let calls: string[];
let list: SudoRequest[];
const open: Array<() => void> = [];

beforeEach(() => {
  calls = [];
  list = [REQUEST];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    const json = { status: 200, headers: { "content-type": "application/json" } };

    if (path === "/api/sudo/requests/s1/deny" && method === "POST") {
      list = list.filter((item) => item.id !== "s1");
      return new Response(null, { status: 204 });
    }

    if (path === "/api/sudo/requests") return new Response(JSON.stringify(list), json);
    if (path === "/api/hosts")
      return new Response(JSON.stringify([{ id: "node1", name: "Build box", status: "ok" }]), json);
    if (path === "/api/hosts/node1/instances")
      return new Response(
        JSON.stringify([{ id: "inst1", name: "api server", path: "/srv", state: "running", startedAt: null }]),
        json,
      );
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const helper of open.splice(0)) helper();
  document.body.innerHTML = "";
});

// The harness holds the refresh bar of the app shell. It listens to the whole query cache, so a row test fails with
// state_unsafe_mutation when the list adds a query inside a derived value (the 500 page of the browser).
function show() {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(SudoRequestListHarness, { target, props: { client: createQueryClient() } });
  open.push(() => unmount(mounted));
  flushSync();
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-sudo]")];
const deny = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === "Deny")!;

test("the card is hidden while the list is empty", async () => {
  list = [];
  show();
  await vi.waitFor(() => expect(calls).toContain("GET /api/sudo/requests"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(document.body.textContent).not.toContain("Sudo requests");
  expect(rows().length).toBe(0);
});

test("the card is hidden when the list cannot be read", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }));
  show();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(document.body.textContent).not.toContain("Sudo requests");
});

test("a row shows the node, the instance, the reason and the time left", async () => {
  show();
  await vi.waitFor(() => expect(rows().length).toBe(1));
  await vi.waitFor(() => expect(rows()[0]!.textContent).toContain("api server"));
  const text = rows()[0]!.textContent!;
  expect(text).toContain("Build box");
  expect(text).toContain("install the package");
  expect(text).toMatch(/4 min/);
  expect(document.body.textContent).toContain("Sudo requests");
});

test("a row falls back to the ids when no name is known", async () => {
  list = [{ ...REQUEST, nodeId: "node9", instanceId: "inst9" }];
  show();
  await vi.waitFor(() => expect(rows().length).toBe(1));
  expect(rows()[0]!.textContent).toContain("node9");
  expect(rows()[0]!.textContent).toContain("inst9");
});

test("Open links to the authorize page in a new tab and the page never shows the link", async () => {
  show();
  await vi.waitFor(() => expect(rows().length).toBe(1));
  const link = [...rows()[0]!.querySelectorAll("a")].find((item) => item.textContent?.trim() === "Open")!;
  expect(link.getAttribute("href")).toBe(LINK);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(rows()[0]!.textContent).not.toContain("auth.example");
  expect(rows()[0]!.textContent).not.toContain("code_challenge");
});

test("Deny calls the route once and the row goes away", async () => {
  show();
  await vi.waitFor(() => expect(rows().length).toBe(1));
  deny().click();
  flushSync();
  await vi.waitFor(() => expect(rows().length).toBe(0));
  expect(calls.filter((item) => item === "POST /api/sudo/requests/s1/deny").length).toBe(1);
});

test("a request of a device-only node says to approve on the phone and has no authentik button", async () => {
  list = [{ ...REQUEST, deviceOnly: true }];
  show();
  await vi.waitFor(() => expect(rows().length).toBe(1));
  expect(rows()[0]!.textContent).toContain("Approve on your phone");
  expect([...rows()[0]!.querySelectorAll("a")].some((item) => item.textContent?.trim() === "Open")).toBe(false);
  expect(deny()).toBeDefined();
});

test("an entry of a device change is not a sudo request", async () => {
  list = [{ ...REQUEST, id: "c9", nodeId: "" }];
  show();
  await vi.waitFor(() => expect(calls).toContain("GET /api/sudo/requests"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rows().length).toBe(0);
});
