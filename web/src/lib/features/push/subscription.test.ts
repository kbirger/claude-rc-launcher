import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";
import { inRoot } from "../../../../test/effect-root.svelte";
import { ApiError } from "../../shared/http";
import { createPushSubscriptionModel, keyBytes, pushSupported, repairPush, type PushApi } from "./subscription.svelte";

let permission: NotificationPermission;
let existing: { endpoint: string; toJSON: () => unknown; unsubscribe: ReturnType<typeof vi.fn> } | null;
let pushManager: { getSubscription: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> };
let api: { [Name in keyof PushApi]: Mock<PushApi[Name]> };

const fakeSub = (endpoint: string) => ({
  endpoint,
  toJSON: () => ({ endpoint }),
  unsubscribe: vi.fn(async () => true),
});

beforeEach(() => {
  permission = "default";
  existing = null;
  pushManager = {
    getSubscription: vi.fn(async () => existing),
    subscribe: vi.fn(async () => fakeSub("https://push.example/1")),
  };
  api = {
    getKey: vi.fn(async () => ({ key: "-_8" })),
    subscribe: vi.fn(async () => undefined),
    unsubscribe: vi.fn(async () => undefined),
  };
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", {
    get permission() {
      return permission;
    },
    requestPermission: vi.fn(async () => permission),
  });
  vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager }) } });
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

let stored: Map<string, string>;
const CHOICE = "claude-rc:push";

const mount = () => inRoot(() => createPushSubscriptionModel(api));

describe("push helpers", () => {
  test("keyBytes decodes base64url", () => {
    expect([...keyBytes("-_8")]).toEqual([251, 255]);
  });

  test("push needs a service worker, PushManager and Notification", () => {
    expect(pushSupported()).toBe(true);
    vi.stubGlobal("PushManager", undefined);
    expect(pushSupported()).toBe(false);
  });
});

describe("push subscription model", () => {
  test("sync reads the subscription and registers it again when the permission is granted", async () => {
    permission = "granted";
    existing = fakeSub("https://push.example/old");
    const { value: model, dispose } = mount();
    await model.sync();
    expect(model.on).toBe(true);
    expect(api.subscribe).toHaveBeenCalledWith({ endpoint: "https://push.example/old" });
    dispose();
  });

  test("a denied permission reads as off and denied", async () => {
    permission = "denied";
    existing = fakeSub("https://push.example/old");
    const { value: model, dispose } = mount();
    await model.sync();
    expect(model.denied).toBe(true);
    expect(model.on).toBe(false);
    expect(api.subscribe).not.toHaveBeenCalled();
    dispose();
  });

  test("turning on asks the permission, subscribes with the key bytes and posts the subscription", async () => {
    permission = "granted";
    const { value: model, dispose } = mount();
    expect(await model.change(true)).toBe(true);
    expect(pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array([251, 255]),
    });
    expect(api.subscribe).toHaveBeenCalledWith({ endpoint: "https://push.example/1" });
    expect(model.busy).toBe(false);
    dispose();
  });

  test("a refused permission stays off with a message", async () => {
    permission = "denied";
    const { value: model, dispose } = mount();
    expect(await model.change(true)).toBe(false);
    expect(model.problem).toBe("Notifications are not allowed for this site.");
    expect(model.denied).toBe(true);
    dispose();
  });

  test("a hub that refuses the subscription makes the browser drop it", async () => {
    permission = "granted";
    const made = fakeSub("https://push.example/1");
    pushManager.subscribe.mockResolvedValue(made);
    api.subscribe.mockRejectedValue(new Error("the hub refused"));
    const { value: model, dispose } = mount();
    expect(await model.change(true)).toBe(false);
    expect(made.unsubscribe).toHaveBeenCalled();
    expect(model.problem).toBe("the hub refused");
    dispose();
  });

  test("turning off tells the hub first, and a 404 of the hub still ends the subscription", async () => {
    permission = "granted";
    existing = fakeSub("https://push.example/old");
    api.unsubscribe.mockRejectedValue(new ApiError(404, "not found"));
    const { value: model, dispose } = mount();
    await model.sync();
    expect(await model.change(false)).toBe(false);
    expect(api.unsubscribe).toHaveBeenCalledWith("https://push.example/old");
    expect(existing.unsubscribe).toHaveBeenCalled();
    expect(model.problem).toBe("");
    dispose();
  });

  test("a hub that fails the turn off keeps the browser subscription and the switch on", async () => {
    permission = "granted";
    existing = fakeSub("https://push.example/old");
    api.unsubscribe.mockRejectedValue(new ApiError(500, "down"));
    const { value: model, dispose } = mount();
    await model.sync();
    expect(await model.change(false)).toBe(true);
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(model.problem).toBe("down");
    dispose();
  });
});

describe("the choice of the device", () => {
  test("a device that never saved a choice takes it from a granted subscription and saves it", async () => {
    permission = "granted";
    existing = fakeSub("https://push.example/old");
    const { value: model, dispose } = mount();
    await model.sync();
    expect(model.on).toBe(true);
    expect(stored.get(CHOICE)).toBe("on");
    dispose();
  });

  test("a device with no subscription and no saved choice is off and saves nothing", async () => {
    permission = "granted";
    const { value: model, dispose } = mount();
    await model.sync();
    expect(model.on).toBe(false);
    expect(stored.has(CHOICE)).toBe(false);
    dispose();
  });

  test("a choice of on with a lost subscription makes a new one and registers it", async () => {
    permission = "granted";
    stored.set(CHOICE, "on");
    const { value: model, dispose } = mount();
    await model.sync();
    expect(model.on).toBe(true);
    await vi.waitFor(() => expect(api.subscribe).toHaveBeenCalledWith({ endpoint: "https://push.example/1" }));
    expect(pushManager.subscribe).toHaveBeenCalled();
    dispose();
  });

  test("a choice of on without permission is on and blocked, and asks nothing", async () => {
    stored.set(CHOICE, "on");
    const { value: model, dispose } = mount();
    await model.sync();
    expect(model.on).toBe(true);
    expect(model.blocked).toBe(true);
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    dispose();
  });

  test("a choice of off keeps the switch off even with a subscription, and registers nothing", async () => {
    permission = "granted";
    stored.set(CHOICE, "off");
    existing = fakeSub("https://push.example/old");
    const { value: model, dispose } = mount();
    await model.sync();
    expect(model.on).toBe(false);
    expect(api.subscribe).not.toHaveBeenCalled();
    dispose();
  });

  test("a change saves the choice only when it succeeds", async () => {
    permission = "granted";
    const { value: model, dispose } = mount();
    api.subscribe.mockRejectedValueOnce(new Error("the hub refused"));
    await model.change(true);
    expect(stored.has(CHOICE)).toBe(false);
    await model.change(true);
    expect(stored.get(CHOICE)).toBe("on");
    existing = fakeSub("https://push.example/1");
    await model.change(false);
    expect(stored.get(CHOICE)).toBe("off");
    dispose();
  });

  test("a service worker that never starts fails the sync with a message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("navigator", { serviceWorker: { ready: new Promise(() => {}) } });
    stored.set(CHOICE, "on");
    const { value: model, dispose } = mount();
    const done = model.sync();
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(model.on).toBe(true);
    expect(model.problem).toContain("did not start");
    dispose();
  });
});

describe("repair at app start", () => {
  test("nothing happens without a choice of on", async () => {
    permission = "granted";
    expect(await repairPush(api)).toBe("off");
    stored.set(CHOICE, "off");
    expect(await repairPush(api)).toBe("off");
    expect(api.subscribe).not.toHaveBeenCalled();
  });

  test("a choice of on without permission is blocked", async () => {
    stored.set(CHOICE, "on");
    expect(await repairPush(api)).toBe("blocked");
    expect(api.subscribe).not.toHaveBeenCalled();
  });

  test("a choice of on registers the subscription again", async () => {
    permission = "granted";
    stored.set(CHOICE, "on");
    existing = fakeSub("https://push.example/old");
    expect(await repairPush(api)).toBe("repaired");
    expect(api.subscribe).toHaveBeenCalledWith({ endpoint: "https://push.example/old" });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  test("a refused registration is a failure and never throws", async () => {
    permission = "granted";
    stored.set(CHOICE, "on");
    api.subscribe.mockRejectedValue(new Error("down"));
    expect(await repairPush(api)).toBe("failed");
  });

  test("a browser without push is off", async () => {
    vi.stubGlobal("PushManager", undefined);
    stored.set(CHOICE, "on");
    expect(await repairPush(api)).toBe("off");
  });
});
