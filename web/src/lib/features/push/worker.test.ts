import { expect, test, vi } from "vitest";
import {
  handleClick,
  notificationOptions,
  parsePush,
  pickWindow,
  renewSubscription,
  safeUrl,
  showPush,
  type RenewDeps,
} from "./worker";

const ORIGIN = "https://hub.example";

test("pickWindow opens a new window when the app is not open", () => {
  expect(pickWindow([], "/access?grant=g1", ORIGIN)).toBeUndefined();
});

test("pickWindow sends the open app on another page to the approval of the request", () => {
  expect(pickWindow([`${ORIGIN}/`], "/access?grant=g1", ORIGIN)).toEqual({ index: 0, navigate: true });
});

test("pickWindow prefers a window on the same page, and moves it when the query differs", () => {
  const windows = [`${ORIGIN}/`, `${ORIGIN}/access`];
  expect(pickWindow(windows, "/access?grant=g1", ORIGIN)).toEqual({ index: 1, navigate: true });
  expect(pickWindow([`${ORIGIN}/access?grant=g1`], "/access?grant=g1", ORIGIN)).toEqual({
    index: 0,
    navigate: false,
  });
});

const message = { title: "SSH", body: "Node wants access", url: "/access", tag: "ssh-g1", grantId: "g1" };

test("parsePush returns undefined for bad JSON", () => {
  expect(parsePush("not json")).toBeUndefined();
  expect(parsePush("[1]")).toBeUndefined();
  expect(parsePush('{"title":"x"}')).toBeUndefined();
  expect(parsePush(JSON.stringify(message))).toEqual(message);
});

test("options carry tag and two actions only with a grant id", () => {
  const withGrant = notificationOptions(message);
  expect(withGrant.tag).toBe("ssh-g1");
  expect(withGrant.body).toBe("Node wants access");
  expect(withGrant.icon).toBe("/icon-192.png");
  expect(withGrant.data).toEqual({ url: "/access", grantId: "g1" });
  expect(withGrant.actions).toEqual([
    { action: "open", title: "Open" },
    { action: "deny", title: "Deny" },
  ]);
  const without = notificationOptions({ ...message, grantId: undefined });
  expect(without.actions).toBeUndefined();
});

const deps = (deny: (id: string) => Promise<Response>) => ({
  deny: vi.fn(deny),
  denySudo: vi.fn(async (_id: string) => new Response(null, { status: 204 })),
  open: vi.fn(async () => {}),
});

test("deny action calls deny and does not open", async () => {
  const fake = deps(async () => new Response("{}", { status: 200 }));
  await handleClick("deny", { url: "/access", grantId: "g1" }, fake);
  expect(fake.deny).toHaveBeenCalledWith("g1");
  expect(fake.open).not.toHaveBeenCalled();
});

test("a 409 from deny opens /access", async () => {
  const fake = deps(async () => new Response("{}", { status: 409 }));
  await handleClick("deny", { url: "/access", grantId: "g1" }, fake);
  expect(fake.open).toHaveBeenCalledWith("/access");
});

test("a thrown deny opens /access", async () => {
  const fake = deps(async () => {
    throw new Error("offline");
  });
  await handleClick("deny", { url: "/access", grantId: "g1" }, fake);
  expect(fake.open).toHaveBeenCalledWith("/access");
});

test("no action opens the url", async () => {
  const fake = deps(async () => new Response("{}"));
  await handleClick("", { url: "/access", grantId: "g1" }, fake);
  await handleClick("open", { url: "/access" }, fake);
  expect(fake.open).toHaveBeenCalledTimes(2);
  expect(fake.deny).not.toHaveBeenCalled();
});

test("safeUrl keeps a path of this site and replaces anything else with /access", () => {
  expect(safeUrl("/access")).toBe("/access");
  expect(safeUrl("/access?target=a")).toBe("/access?target=a");
  expect(safeUrl("https://evil.example")).toBe("/access");
  expect(safeUrl("//evil.example")).toBe("/access");
  expect(safeUrl("/\\evil.example")).toBe("/access");
  expect(safeUrl("javascript:alert(1)")).toBe("/access");
  expect(safeUrl(undefined)).toBe("/access");
});

test("a bad url in a push or in click data never reaches open", async () => {
  expect(parsePush(JSON.stringify({ ...message, url: "https://evil.example" }))?.url).toBe("/access");
  expect(notificationOptions({ ...message, url: "//evil.example" }).data).toEqual({ url: "/access", grantId: "g1" });
  const fake = deps(async () => new Response("{}"));
  await handleClick("open", { url: "https://evil.example" }, fake);
  expect(fake.open).toHaveBeenCalledWith("/access");
});

test("a close message shows a notification with the same tag and closes it and the earlier one", async () => {
  const order: string[] = [];
  const earlier = { close: vi.fn(() => order.push("close-earlier")) };
  const fresh = { close: vi.fn(() => order.push("close-new")) };
  const registration = {
    showNotification: vi.fn(async (_title: string, _options?: NotificationOptions) => {
      order.push("show");
    }),
    getNotifications: vi.fn(async (_filter?: { tag?: string }) => [earlier, fresh]),
  };

  await showPush(
    { title: "SSH request answered", body: "", url: "/access", tag: "ssh-g1", grantId: "g1", close: true },
    registration,
  );

  expect(registration.showNotification).toHaveBeenCalledTimes(1);
  expect(registration.showNotification.mock.calls[0]![1]).toMatchObject({ tag: "ssh-g1" });
  expect(registration.getNotifications).toHaveBeenCalledWith({ tag: "ssh-g1" });
  expect(order).toEqual(["close-earlier", "close-new", "show", "close-earlier", "close-new"]);
});

test("a normal message only shows and closes nothing", async () => {
  const registration = { showNotification: vi.fn(async () => {}), getNotifications: vi.fn(async () => []) };
  await showPush(message, registration);
  expect(registration.showNotification).toHaveBeenCalledWith("SSH", expect.objectContaining({ tag: "ssh-g1" }));
  expect(registration.getNotifications).not.toHaveBeenCalled();
});

test("a close message never rejects when the lookup fails once, and nothing of the tag stays open", async () => {
  const open = new Set<{ close: () => void }>();
  let lookups = 0;
  const registration = {
    showNotification: vi.fn(async () => {
      const item = { close: () => open.delete(item) };
      open.add(item);
    }),
    getNotifications: vi.fn(async () => {
      lookups++;
      if (lookups === 2) throw new Error("lookup failed");
      return [...open];
    }),
  };

  await expect(
    showPush({ title: "x", body: "", url: "/access", tag: "ssh-g1", close: true }, registration),
  ).resolves.toBeUndefined();
  expect(open.size).toBe(0);
});

test("a close message does not reject when every lookup fails", async () => {
  const registration = {
    showNotification: vi.fn(async () => {}),
    getNotifications: vi.fn(async () => {
      throw new Error("down");
    }),
  };
  await expect(
    showPush({ title: "x", body: "", url: "/access", tag: "ssh-g1", close: true }, registration),
  ).resolves.toBeUndefined();
});

const sudoMessage = {
  title: "Sudo approval requested",
  body: "Build box on api",
  url: "/sudo/open/s1",
  tag: "sudo-s1",
  sudoRequestId: "s1",
};

test("a sudo push keeps its request id, and its notification has Open and Deny", () => {
  expect(parsePush(JSON.stringify(sudoMessage))).toEqual(sudoMessage);
  const options = notificationOptions(sudoMessage);
  expect(options.data).toEqual({ url: "/sudo/open/s1", sudoRequestId: "s1" });
  expect(options.actions).toEqual([
    { action: "open", title: "Open" },
    { action: "deny", title: "Deny" },
  ]);
});

test("the deny action of a sudo push asks the sudo route, not the SSH one", async () => {
  const fake = {
    deny: vi.fn(async () => new Response("{}")),
    denySudo: vi.fn(async (_id: string) => new Response(null, { status: 204 })),
    open: vi.fn(async () => {}),
  };
  await handleClick("deny", { url: "/sudo/open/s1", sudoRequestId: "s1" }, fake);
  expect(fake.denySudo).toHaveBeenCalledWith("s1");
  expect(fake.deny).not.toHaveBeenCalled();
  expect(fake.open).not.toHaveBeenCalled();
});

test("a failed sudo deny opens the page, and Open goes to the url of the push", async () => {
  const fake = {
    deny: vi.fn(async () => new Response("{}")),
    denySudo: vi.fn(async (_id: string) => new Response("{}", { status: 404 })),
    open: vi.fn(async () => {}),
  };
  await handleClick("deny", { url: "/sudo/open/s1", sudoRequestId: "s1" }, fake);
  expect(fake.open).toHaveBeenCalledWith("/sudo/open/s1");
  await handleClick("open", { url: "/sudo/open/s1", sudoRequestId: "s1" }, fake);
  expect(fake.open).toHaveBeenCalledTimes(2);
  expect(fake.deny).not.toHaveBeenCalled();
});

const renewDeps = (overrides: Partial<RenewDeps> = {}) => ({
  oldKey: undefined,
  newSubscription: undefined,
  hubKey: vi.fn(async () => "-_8"),
  subscribe: vi.fn(async () => ({ toJSON: () => ({ endpoint: "https://push.example/made" }) })),
  register: vi.fn(async (_json: unknown) => new Response(null, { status: 204 })),
  ...overrides,
});

test("renewSubscription registers the new subscription that the browser gave", async () => {
  const deps = renewDeps({ newSubscription: { toJSON: () => ({ endpoint: "https://push.example/new" }) } });
  expect(await renewSubscription(deps)).toBe(true);
  expect(deps.subscribe).not.toHaveBeenCalled();
  expect(deps.register).toHaveBeenCalledWith({ endpoint: "https://push.example/new" });
});

test("renewSubscription subscribes with the old key when the browser gave no new subscription", async () => {
  const oldKey = new Uint8Array([1, 2]);
  const deps = renewDeps({ oldKey });
  expect(await renewSubscription(deps)).toBe(true);
  expect(deps.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: oldKey });
  expect(deps.hubKey).not.toHaveBeenCalled();
  expect(deps.register).toHaveBeenCalledWith({ endpoint: "https://push.example/made" });
});

test("renewSubscription asks the hub for the key when the old subscription has none", async () => {
  const deps = renewDeps();
  expect(await renewSubscription(deps)).toBe(true);
  expect(deps.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([251, 255]),
  });
});

test("renewSubscription never rejects and reports a refused registration", async () => {
  const refused = renewDeps({ register: vi.fn(async () => new Response(null, { status: 401 })) });
  expect(await renewSubscription(refused)).toBe(false);
  const offline = renewDeps({
    hubKey: vi.fn(async () => {
      throw new Error("offline");
    }),
  });
  expect(await renewSubscription(offline)).toBe(false);
});
