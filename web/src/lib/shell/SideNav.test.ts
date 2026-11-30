// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("$app/state", () => ({ page: { url: { pathname: "/sessions" } } }));

import SideNavHarness from "./SideNavHarness.svelte";

const open: Array<() => void> = [];
let status: unknown;
let grants: unknown[];
beforeEach(() => {
  status = { setUp: true, method: "passphrase", nodes: [] };
  grants = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    const path = String(url);
    const body = path === "/api/ssh/status" ? status : path === "/api/ssh/grants" ? grants : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show(role: "read" | "write" | "admin") {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(SideNavHarness, { target, props: { role } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

const links = (item: ParentNode) => [...item.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Pages"] a')];

const grant = (id: string, state: string) => ({
  id,
  nodeId: "n",
  instanceId: "i",
  targetId: "t",
  minutes: 60,
  test: false,
  state,
  requestedAt: 1,
});

test("the sidebar lists the pages in menu order", () => {
  const item = show("write");
  expect(links(item).map((link) => link.textContent!.trim())).toEqual([
    "Sessions",
    "Instances",
    "Nodes",
    "Updates",
    "Appearance",
    "GitHub",
  ]);
});

test("an admin also gets SSH access, with the count of pending requests", async () => {
  grants = [grant("a", "pending"), grant("b", "pending"), grant("c", "active")];
  const item = show("admin");
  const ssh = links(item).find((link) => link.textContent!.includes("SSH access"));
  expect(ssh).toBeDefined();
  await vi.waitFor(() => expect(ssh!.querySelector("[data-pending-grants]")?.textContent?.trim()).toBe("2"));
});

test("the current page is marked", () => {
  const item = show("write");
  const marked = links(item).filter((link) => link.getAttribute("aria-current") === "page");
  expect(marked.map((link) => link.textContent!.trim())).toEqual(["Sessions"]);
});

test("the GitHub link opens in a new tab", () => {
  const github = links(show("write")).find((link) => link.textContent!.includes("GitHub"))!;
  expect(github.getAttribute("target")).toBe("_blank");
  expect(github.getAttribute("rel")).toContain("noopener");
});

test("the sidebar shows only on a wide screen", () => {
  const nav = show("write").querySelector('nav[aria-label="Pages"]')!;
  expect(nav.classList.contains("hidden")).toBe(true);
  expect(nav.classList.contains("lg:flex")).toBe(true);
});
