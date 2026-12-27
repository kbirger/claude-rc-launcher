// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import { writeChoice } from "./choice";
import NotifySwitchHarness from "./NotifySwitchHarness.svelte";

type Call = { method: string; url: string; body: unknown };
let calls: Call[];
let hubFails: boolean;
let permission: NotificationPermission;
let existing: { endpoint: string; toJSON: () => unknown; unsubscribe: ReturnType<typeof vi.fn> } | null;
let pushManager: { getSubscription: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> };
const open: Array<() => void> = [];
const KEY = "-_8"; // base64url for bytes 251, 255

function fakeSub(endpoint: string) {
  return {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: "a", auth: "b" } }),
    unsubscribe: vi.fn(async () => true),
  };
}

beforeEach(() => {
  localStorage.clear();
  calls = [];
  hubFails = false;
  permission = "default";
  existing = null;
  pushManager = {
    getSubscription: vi.fn(async () => existing),
    subscribe: vi.fn(async () => fakeSub("https://push.example/1")),
  };
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", {
    get permission() {
      return permission;
    },
    requestPermission: vi.fn(async () => {
      permission = "granted";
      return permission;
    }),
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager }) },
  });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    calls.push({
      method: init?.method ?? "GET",
      url: path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (hubFails && path !== "/api/push/key")
      return new Response(JSON.stringify({ error: "the hub refused" }), { status: 500 });
    if (path === "/api/push/test") return new Response(JSON.stringify({ sent: 2, failed: 1 }), { status: 200 });
    if (path === "/api/push/key") return new Response(JSON.stringify({ key: KEY }), { status: 200 });
    return new Response(null, { status: 204 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
  for (const helper of open.splice(0)) helper();
  document.body.innerHTML = "";
});

async function show(canAdmin = true) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(NotifySwitchHarness, { target, props: { client: createQueryClient(), canAdmin } });
  open.push(() => unmount(mounted));
  flushSync();
  await vi.waitFor(() => expect(target.textContent).not.toBe(""));
  return target;
}

// The switch is the shadcn Switch: a bits-ui button with role="switch". Its state is in aria-checked.
const toggle = (target: HTMLElement) => target.querySelector<HTMLButtonElement>('[data-slot="switch"]')!;
const isOn = (target: HTMLElement) => toggle(target).getAttribute("aria-checked") === "true";

test("NotifySwitch says so without PushManager", async () => {
  vi.stubGlobal("PushManager", undefined);
  Reflect.deleteProperty(globalThis, "PushManager");
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(NotifySwitchHarness, { target, props: { client: createQueryClient(), canAdmin: true } });
  open.push(() => unmount(mounted));
  flushSync();
  await Promise.resolve();
  expect(target.textContent?.trim()).toBe("This browser cannot receive notifications.");
  expect(target.querySelector('[data-slot="switch"]')).toBeNull();
});

test("NotifySwitch says how to allow notifications when permission is denied, and stays usable", async () => {
  permission = "denied";
  const target = await show();
  expect(toggle(target).disabled).toBe(false);
  expect(isOn(target)).toBe(false);
  expect(target.textContent?.replace(/\s+/g, " ")).toContain("browser settings");
});

test("a saved choice of on shows the switch on and says when the permission is missing", async () => {
  localStorage.setItem("claude-rc:push", "on");
  const target = await show();
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
  expect(target.textContent?.replace(/\s+/g, " ")).toContain("does not have permission");
  expect(toggle(target).disabled).toBe(false);
  expect(calls.some((call) => call.url === "/api/push/subscribe")).toBe(false);
});

test("turning on saves the choice, and turning off saves it too", async () => {
  const target = await show();
  toggle(target).click();
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
  expect(localStorage.getItem("claude-rc:push")).toBe("on");
  existing = fakeSub("https://push.example/1");
  toggle(target).click();
  await vi.waitFor(() => expect(isOn(target)).toBe(false));
  expect(localStorage.getItem("claude-rc:push")).toBe("off");
});

test("a service worker that never starts ends the change with a message instead of a stuck switch", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  try {
    permission = "granted";
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { ready: new Promise(() => {}) } });
    const target = document.createElement("div");
    document.body.append(target);
    const mounted = mount(NotifySwitchHarness, { target, props: { client: createQueryClient(), canAdmin: true } });
    open.push(() => unmount(mounted));
    flushSync();
    await vi.advanceTimersByTimeAsync(10_000);
    toggle(target).click();
    await vi.advanceTimersByTimeAsync(10_000);
    flushSync();
    expect(target.querySelector('[role="alert"]')?.textContent).toContain("did not start");
    expect(toggle(target).disabled).toBe(false);
    expect(isOn(target)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("turning on asks permission, subscribes with the hub key and posts the subscription", async () => {
  const target = await show();
  expect(target.textContent).toContain("Notify this device");
  toggle(target).click();
  await vi.waitFor(() => expect(calls.some((call) => call.url === "/api/push/subscribe")).toBe(true));
  expect(pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([251, 255]),
  });
  const post = calls.find((call) => call.url === "/api/push/subscribe")!;
  expect(post.method).toBe("POST");
  expect(post.body).toEqual({ endpoint: "https://push.example/1", keys: { p256dh: "a", auth: "b" } });
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
});

test("turning off unsubscribes the browser and calls the hub", async () => {
  permission = "granted";
  existing = fakeSub("https://push.example/1");
  const target = await show();
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
  toggle(target).click();
  await vi.waitFor(() => expect(existing!.unsubscribe).toHaveBeenCalled());
  await vi.waitFor(() => expect(calls.some((call) => call.url === "/api/push/unsubscribe")).toBe(true));
  expect(calls.find((call) => call.url === "/api/push/unsubscribe")!.body).toEqual({
    endpoint: "https://push.example/1",
  });
  await vi.waitFor(() => expect(isOn(target)).toBe(false));
});

test("NotifySwitch shows an error text when the hub refuses", async () => {
  hubFails = true;
  const target = await show();
  toggle(target).click();
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain("the hub refused"));
  expect(isOn(target)).toBe(false);
});

test("a hub failure on turn off keeps the browser subscription, keeps the switch on and shows the error", async () => {
  permission = "granted";
  existing = fakeSub("https://push.example/1");
  const target = await show();
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
  hubFails = true;
  toggle(target).click();
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain("the hub refused"));
  expect(existing.unsubscribe).not.toHaveBeenCalled();
  expect(isOn(target)).toBe(true);
});

test("on mount, an existing subscription with granted permission is posted to the hub again", async () => {
  permission = "granted";
  existing = fakeSub("https://push.example/1");
  const target = await show();
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
  await vi.waitFor(() => expect(calls.some((call) => call.url === "/api/push/subscribe")).toBe(true));
  expect(calls.find((call) => call.url === "/api/push/subscribe")!.body).toEqual({
    endpoint: "https://push.example/1",
    keys: { p256dh: "a", auth: "b" },
  });
});

test("on mount, a refused re-register is ignored and the switch stays on", async () => {
  permission = "granted";
  existing = fakeSub("https://push.example/1");
  hubFails = true;
  const target = await show();
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
  await vi.waitFor(() => expect(calls.some((call) => call.url === "/api/push/subscribe")).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(target.querySelector('[role="alert"]')).toBeNull();
  expect(isOn(target)).toBe(true);
});

test("on mount, nothing is posted when there is no subscription or the permission is not granted", async () => {
  permission = "default";
  existing = fakeSub("https://push.example/1");
  await show();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls.some((call) => call.url === "/api/push/subscribe")).toBe(false);
});

test("the switch is the shadcn Switch, named by its label", async () => {
  const target = await show();
  expect(toggle(target).tagName).toBe("BUTTON");
  expect(toggle(target).getAttribute("role")).toBe("switch");
  expect(toggle(target).closest("label")?.textContent).toContain("Notify this device");
  expect(target.querySelector('input[type="checkbox"]')).toBeNull();
});

const testButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) =>
    item.textContent?.includes("Send a test notification"),
  );

test("an admin with notifications on can send a test, and the page says what became of it", async () => {
  permission = "granted";
  existing = fakeSub("https://push.example/1");
  writeChoice("on");
  const target = await show();
  await vi.waitFor(() => expect(testButton()).toBeDefined());
  testButton()!.click();
  await vi.waitFor(() => expect(target.querySelector('[role="status"]')?.textContent).toContain("Sent to 2 devices"));
  expect(calls).toContainEqual({ method: "POST", url: "/api/push/test", body: undefined });
});

test("there is no test button while notifications are off", async () => {
  const off = await show();
  expect(isOn(off)).toBe(false);
  expect(testButton()).toBeUndefined();
});

test("there is no test button for a user who is not an admin", async () => {
  permission = "granted";
  existing = fakeSub("https://push.example/1");
  writeChoice("on");
  const target = await show(false);
  await vi.waitFor(() => expect(isOn(target)).toBe(true));
  expect(testButton()).toBeUndefined();
});
