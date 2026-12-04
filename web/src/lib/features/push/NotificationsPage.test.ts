// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import NotificationsPageHarness from "./NotificationsPageHarness.svelte";

const open: Array<() => void> = [];
const fetched = vi.fn(async () => new Response(null, { status: 204 }));

beforeEach(() => {
  fetched.mockClear();
  vi.stubGlobal("fetch", fetched);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission: "default" });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager: { getSubscription: async () => null } }) },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show(canAdmin: boolean) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(NotificationsPageHarness, { target, props: { canAdmin } });
  open.push(() => unmount(mounted));
  flushSync();
  return target;
}

test("an admin with push sees the switch", () => {
  expect(show(true).textContent).toContain("Notify this device");
});

test("a browser without push says so", () => {
  Reflect.deleteProperty(globalThis, "PushManager");
  expect(show(true).textContent).toContain("This browser cannot receive notifications.");
});

test("a user who is not an admin gets a message and no call", async () => {
  const target = show(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(target.textContent).toContain("Only an admin can turn on notifications.");
  expect(target.querySelector('[data-slot="switch"]')).toBeNull();
  expect(fetched).not.toHaveBeenCalled();
});
