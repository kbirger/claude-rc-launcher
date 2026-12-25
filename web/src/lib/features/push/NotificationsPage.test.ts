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

const switchOf = (target: HTMLElement) => target.querySelector('[data-slot="switch"]');

test("an admin sees the switch, and the text names SSH and sudo requests", () => {
  const target = show(true);
  expect(switchOf(target)).not.toBeNull();
  expect(target.textContent).toContain("when a node asks for SSH or sudo access");
});

test("a user who is not an admin sees the switch, and the text says that only admins get the requests", () => {
  const target = show(false);
  expect(switchOf(target)).not.toBeNull();
  expect(target.textContent).toContain("only admins get SSH and sudo requests");
  expect(target.textContent).not.toContain("when a node asks");
});

test("a browser without push says so", () => {
  Reflect.deleteProperty(globalThis, "PushManager");
  expect(show(true).textContent).toContain("This browser cannot receive notifications.");
});
