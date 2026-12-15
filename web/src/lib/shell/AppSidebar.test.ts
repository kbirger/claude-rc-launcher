// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { QueryClient } from "@tanstack/svelte-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const at = vi.hoisted(() => ({ page: { url: { pathname: "/sessions" } } }));
vi.mock("$app/state", () => at);
const nav = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock("$app/navigation", async (actual) => ({ ...(await actual<object>()), ...nav }));

import AppSidebarHarness from "./AppSidebarHarness.svelte";

const open: Array<() => void> = [];
let status: unknown;
let grants: unknown[];
let sudo: unknown[];
beforeEach(() => {
  status = { setUp: true, method: "passphrase", nodes: [] };
  grants = [];
  sudo = [];
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    const path = String(url);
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

function show(role: "read" | "write" | "admin", client?: QueryClient, noLogin = false) {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(AppSidebarHarness, { target, props: { role, client, noLogin } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

const pages = (item: ParentNode) =>
  [...item.querySelectorAll<HTMLAnchorElement>('[data-slot="sidebar-content"] a')].filter(
    (link) => !link.closest("[hidden]"),
  );
const text = (link: Element) => link.textContent!.trim();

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

test("the sidebar is hidden below 1024px by a wrapper, so the shadcn files keep their md breakpoint", () => {
  const item = show("write");
  const wrapper = item.querySelector('[data-slot="sidebar"]')!.closest(".lg\\:contents")!;
  expect(wrapper).not.toBeNull();
  expect(wrapper.classList).toContain("hidden");
});

test("the sidebar lists the pages in menu order", () => {
  const item = show("write");
  expect(pages(item).map(text)).toEqual(["Sessions", "Instances", "Nodes", "Updates"]);
});

test("an admin gets Access requests, which alone counts the grants and the sudo requests", async () => {
  grants = [grant("a", "pending"), grant("c", "active")];
  sudo = [{ id: "s1" }];
  const item = show("admin");
  settings().click();
  flushSync();
  const access = pages(item).find((link) => text(link).includes("Access requests"))!;
  expect(access.getAttribute("href")).toBe("/access");
  await vi.waitFor(() => expect(item.querySelector('[data-slot="sidebar-menu-badge"]')?.textContent?.trim()).toBe("2"));
  expect(item.querySelectorAll('[data-slot="sidebar-menu-badge"]')).toHaveLength(1);
  expect(item.querySelector('[data-slot="sidebar-menu-badge"]')!.parentElement).toBe(access.parentElement);
});

test("the current page is marked", () => {
  const item = show("write");
  const marked = pages(item).filter((link) => link.getAttribute("aria-current") === "page");
  expect(marked.map(text)).toEqual(["Sessions"]);
});

test("the logo goes to the session list", () => {
  const logo = show("write").querySelector<HTMLAnchorElement>('[data-slot="sidebar-header"] a')!;
  expect(logo.getAttribute("href")).toBe("/sessions");
});

test("the GitHub link opens in a new tab", () => {
  const github = [...show("write").querySelectorAll<HTMLAnchorElement>('[data-slot="sidebar-footer"] a')].find((link) =>
    text(link).includes("GitHub"),
  )!;
  expect(github.getAttribute("target")).toBe("_blank");
  expect(github.getAttribute("rel")).toContain("noopener");
});

test("the user menu shows the name, and Log out goes to the logout address", async () => {
  const item = show("write");
  const user = item.querySelector<HTMLElement>('[data-slot="sidebar-footer"] [aria-haspopup="menu"]')!;
  expect(user.textContent).toContain("Ada Owner");

  user.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
  );
  flushSync();

  await vi.waitFor(() => expect(document.querySelector('[role="menuitem"]')).not.toBeNull());
  const logout = [...document.querySelectorAll<HTMLAnchorElement>('[role="menuitem"]')].find((entry) =>
    text(entry).includes("Log out"),
  )!;
  expect(logout.getAttribute("href")).toBe("/auth/logout");
});

test("a hub without login shows the name and no Log out", async () => {
  const item = show("admin", undefined, true);
  const user = item.querySelector<HTMLElement>('[data-slot="sidebar-footer"] [aria-haspopup="menu"]')!;

  user.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
  );
  flushSync();

  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')?.textContent).toContain("Ada Owner"));
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Log out");
});

test("Refresh refreshes once, and a second click during the refresh does nothing", async () => {
  const client = new QueryClient();
  let finish!: () => void;
  const spy = vi.spyOn(client, "invalidateQueries").mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const button = show("write", client).querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;

  button.click();
  flushSync();
  button.click();
  flushSync();

  expect(spy).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);

  finish();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
});

test("the toggle collapses the sidebar", () => {
  const item = show("write");
  const sidebar = item.querySelector('[data-slot="sidebar"]')!;
  expect(sidebar.getAttribute("data-state")).toBe("expanded");

  item.querySelector<HTMLButtonElement>('[data-slot="sidebar-trigger"]')!.click();
  flushSync();

  expect(sidebar.getAttribute("data-state")).toBe("collapsed");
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
  show("admin");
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
  show("admin");
  expect(settings().getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector('a[href="/settings/appearance"]')!.getAttribute("aria-current")).toBe("page");
});

test("in the icon-only sidebar, Settings goes to Appearance", () => {
  const item = show("admin");
  item.querySelector<HTMLButtonElement>('[data-slot="sidebar-trigger"]')!.click();
  flushSync();
  item.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click();
  expect(nav.goto).toHaveBeenCalledWith("/settings/appearance");
});
