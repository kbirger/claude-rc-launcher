// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const at = vi.hoisted(() => ({ page: { url: { pathname: "/sessions" } } }));
vi.mock("$app/state", () => at);

import MenuSheetHarness from "./MenuSheetHarness.svelte";

const open: Array<() => void> = [];
let calls: string[];
let status: unknown;
let grants: unknown[];
let sudo: unknown[];
beforeEach(() => {
  calls = [];
  status = { setUp: true, method: "passphrase", nodes: [] };
  grants = [];
  sudo = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    const path = String(url);
    calls.push(path);
    const body =
      path === "/api/ssh/status"
        ? status
        : path === "/api/ssh/grants"
          ? grants
          : path === "/api/sudo/requests"
            ? sudo
            : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  at.page.url.pathname = "/sessions";
  document.body.innerHTML = "";
});

function links(role: "read" | "write" | "admin") {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(MenuSheetHarness, { target, props: { role } });
  open.push(() => unmount(item));
  flushSync();
  return [...document.querySelectorAll("nav[aria-label=Menu] a")].map((link) => [
    link.textContent!.trim(),
    link.getAttribute("href"),
  ]);
}

function openSettings(role: "read" | "write" | "admin") {
  links(role);
  settings().click();
  flushSync();
  return [...document.querySelectorAll("nav[aria-label=Menu] a")].map((link) => link.textContent!.trim());
}

test("a write or read user sees Appearance and Notifications under Settings, and no admin page", () => {
  for (const role of ["write", "read"] as const) {
    const labels = openSettings(role);
    expect(labels).toContain("Appearance");
    expect(labels).toContain("Notifications");
    expect(labels).not.toContain("SSH access");
    for (const close of open.splice(0)) close();
    document.body.innerHTML = "";
  }
});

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
const badge = () => document.querySelector("[data-pending-grants]");

test("the menu badge shows the number of pending grants", async () => {
  grants = [grant("a", "pending"), grant("b", "pending"), grant("c", "active"), grant("d", "ended")];
  openSettings("admin");
  await vi.waitFor(() => expect(badge()?.textContent?.trim()).toBe("2"));
  expect(badge()!.closest("a")!.textContent).toContain("Access requests");
  expect(document.querySelectorAll("[data-pending-grants]")).toHaveLength(1);
  expect(settings().querySelector("[data-pending-grants]")).toBeNull();
});

test("the menu shows no badge when no grant is pending", async () => {
  grants = [grant("c", "active")];
  links("admin");
  await vi.waitFor(() => expect(calls).toContain("/api/ssh/grants"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(badge()).toBeNull();
});

test("the menu reads no grants when SSH is not set up, and none for a user who is not admin", async () => {
  status = { setUp: false, nodes: [] };
  links("admin");
  await vi.waitFor(() => expect(calls).toContain("/api/ssh/status"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).not.toContain("/api/ssh/grants");
  document.body.innerHTML = "";
  calls = [];
  links("write");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toEqual([]);
});

test("a sudo request counts in the badge, with a grant and also when SSH is not set up", async () => {
  grants = [grant("a", "pending")];
  sudo = [{ id: "s1" }];
  links("admin");
  await vi.waitFor(() => expect(badge()?.getAttribute("aria-label")).toBe("2 pending requests"));
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
  status = { setUp: false, nodes: [] };
  links("admin");
  await vi.waitFor(() => expect(badge()?.textContent?.trim()).toBe("1"));
});

const settings = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent!.trim() === "Settings")!;
const hrefs = () =>
  Object.fromEntries(
    [...document.querySelectorAll('a[href^="/settings"]')]
      .filter((link) => !link.closest("[hidden]"))
      .map((link) => [link.textContent!.trim(), link.getAttribute("href")]),
  );

test("Settings is closed on another page, and a click shows the four views", () => {
  links("admin");
  expect(settings().getAttribute("aria-expanded")).toBe("false");
  expect(hrefs()).toEqual({});
  settings().click();
  flushSync();
  expect(settings().getAttribute("aria-expanded")).toBe("true");
  expect(hrefs()).toEqual({
    Appearance: "/settings/appearance",
    Notifications: "/settings/notifications",
    "SSH access": "/settings/ssh",
    "Sudo devices": "/settings/sudo-devices",
    "Phone app": "/settings/phone-app",
  });
});

test("Settings is open on one of its views, and that view is marked", () => {
  at.page.url.pathname = "/settings/appearance";
  links("admin");
  expect(settings().getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector('a[href="/settings/appearance"]')!.getAttribute("aria-current")).toBe("page");
});
