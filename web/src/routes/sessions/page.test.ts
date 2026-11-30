// @vitest-environment jsdom
import { QueryClient } from "@tanstack/svelte-query";
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { HostInfo } from "#lib/features/hosts";
import Harness from "./SessionsPageHarness.svelte";

const search = vi.hoisted(() => ({ value: "" }));
vi.mock("$app/state", () => ({
  page: {
    url: {
      get searchParams() {
        return new URLSearchParams(search.value);
      },
    },
  },
}));
vi.mock("$app/navigation", () => ({ goto: vi.fn(async () => {}), replaceState: vi.fn() }));
vi.mock("#lib/realtime/sessions", () => ({ connectSessions: () => () => {} }));
vi.mock("../../lib/realtime/sessions", () => ({ connectSessions: () => () => {} }));

const realFetch = globalThis.fetch;
beforeEach(() => {
  search.value = "host=local&instance=i&session=s1";
  vi.stubGlobal(
    "fetch",
    async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } }),
  );
});
const open: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = realFetch;
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

const hosts: HostInfo[] = [{ id: "local", name: "hub", status: "ok" }];

function wide() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
}

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["all-sessions"], {
    sessions: [
      {
        id: "s1",
        root: "/proj",
        name: "one",
        startedAt: "2026-11-30T10:00:00Z",
        lastActiveAt: "2026-11-30T10:00:00Z",
        instance: { id: "i", name: "inst", path: "/p", state: "active" },
        host: { id: "local", name: "hub" },
      },
    ],
    hosts: [{ id: "local", name: "hub", status: "ok" }],
  });
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(Harness, { target, props: { client, hosts } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

const filter = (item: HTMLElement) => item.querySelector('input[aria-label="Filter sessions"]');
const links = (item: HTMLElement) => [...item.querySelectorAll("a")].map((link) => link.textContent!.trim());

test("a wide screen shows the list and the open session", () => {
  wide();
  const item = show();
  expect(filter(item)).not.toBeNull();
  expect(links(item)).not.toContain("Back to sessions");
});

test("the list pane has room on its left and bottom for the card borders and the selection ring", () => {
  wide();
  const pane = filter(show())!.closest(".overflow-y-auto")!;
  expect(pane.classList).toContain("pl-1");
  expect(pane.classList).toContain("pb-1");
});

test("the cards keep a gap to a scroll bar that takes room, and the pane reaches into the column gap for it", () => {
  wide();
  const pane = filter(show())!.closest(".overflow-y-auto")!;
  expect(pane.classList).toContain("pr-3");
  expect(pane.classList).toContain("-mr-3");
  expect(pane.classList).toContain("[scrollbar-gutter:stable]");
  expect(pane.classList).toContain("[scrollbar-width:thin]");
  expect(pane.classList).not.toContain("[scrollbar-gutter:stable_both-edges]");
});

test("a narrow screen shows only the open session", () => {
  vi.stubGlobal("matchMedia", undefined);
  const item = show();
  expect(links(item)).toContain("Back to sessions");
  expect(filter(item)).toBeNull();
});

test("a wide screen with an open file shows no session list", () => {
  wide();
  search.value += "&file=src/a.ts";
  const item = show();
  expect(filter(item)).toBeNull();
});
