// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import PushRepairBanner from "./PushRepairBanner.svelte";

let permission: NotificationPermission;
const api = {
  getKey: vi.fn(async () => ({ key: "-_8" })),
  subscribe: vi.fn(async () => undefined),
  unsubscribe: vi.fn(async () => undefined),
};
const open: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  permission = "default";
  api.subscribe.mockClear();
  const made = { endpoint: "https://push.example/1", toJSON: () => ({ endpoint: "https://push.example/1" }) };
  const pushManager = { getSubscription: vi.fn(async () => null), subscribe: vi.fn(async () => made) };
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", {
    get permission() {
      return permission;
    },
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager }) },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
  for (const helper of open.splice(0)) helper();
  document.body.innerHTML = "";
});

function show(admin: boolean) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(PushRepairBanner, { target, props: { admin, api } });
  open.push(() => unmount(mounted));
  flushSync();
  return target;
}

test("an admin who chose notifications sees a banner when the browser does not allow them", async () => {
  localStorage.setItem("claude-rc:push", "on");
  const target = show(true);
  await vi.waitFor(() => expect(target.textContent).toContain("does not allow them"));
  expect(target.querySelector("a")?.getAttribute("href")).toBe("/settings/notifications");
});

test("nothing shows and nothing is called for someone who is not an admin", async () => {
  localStorage.setItem("claude-rc:push", "on");
  const target = show(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(target.textContent?.trim()).toBe("");
  expect(api.subscribe).not.toHaveBeenCalled();
});

test("an allowed choice of on is repaired without a banner", async () => {
  localStorage.setItem("claude-rc:push", "on");
  permission = "granted";
  const target = show(true);
  await vi.waitFor(() => expect(api.subscribe).toHaveBeenCalled());
  expect(target.textContent?.trim()).toBe("");
});
