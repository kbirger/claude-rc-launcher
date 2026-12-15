// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import type { DeviceChange, DeviceKey, DeviceOverview } from "./api";
import { nodeRows, parseDeviceKey } from "./devices.svelte";
import SudoDevicesPageHarness from "./SudoDevicesPageHarness.svelte";

const KEY: DeviceKey = JSON.parse(
  '{"crv":"P-256","kty":"EC","x":"f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU","y":"x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0"}',
);
const ADD: DeviceChange = {
  id: "c1",
  op: "device-add",
  device: { kid: "d-1", name: "Pixel", approver: "owner", key: { ...KEY, crv: "P-256", kty: "EC" } },
  nodes: ["box", "nas"],
  hosts: { h1: "box", h2: "nas" },
  nonce: "n",
  exp: 9_999_999_999,
  createdAt: 5,
  by: "owner",
  state: "approved",
  perNode: { h1: "applied", h2: { refused: "bad key" } },
};
let overview: DeviceOverview;
let calls: string[];
const open: Array<() => void> = [];

beforeEach(() => {
  calls = [];
  overview = {
    devices: [
      {
        kid: "d-1",
        name: "Pixel",
        approver: "owner",
        key: ADD.device.key!,
        fingerprint: "abcd1234ef567890aa",
        addedAt: 1,
      },
    ],
    changes: [ADD],
    nodes: {
      h1: { authentik: true, devices: 1, kids: ["d-1"], node: "box" },
      h2: { authentik: false, devices: 1, node: "nas" },
      h3: { authentik: true, devices: 0, kids: [], node: "new" },
      h4: null,
    },
  };
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}${init?.body ? ` ${String(init.body)}` : ""}`);
    const json = { headers: { "content-type": "application/json" } };
    const answers: Record<string, [number, unknown]> = {
      "GET /api/sudo/devices": [200, overview],
      "POST /api/sudo/devices": [201, { ...ADD, state: "pending" }],
      "DELETE /api/sudo/devices/d-1": [201, { ...ADD, op: "device-remove" }],
      "GET /api/hosts": [
        200,
        [
          { id: "h1", name: "Box", status: "ok" },
          { id: "h2", name: "NAS", status: "ok" },
          { id: "h3", name: "New", status: "ok" },
        ],
      ],
    };
    const [status, body] = answers[`${method} ${path}`] ?? [404, {}];

    return new Response(JSON.stringify(body), { status, ...json });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show(canAdmin = true) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(SudoDevicesPageHarness, { target, props: { client: createQueryClient(), canAdmin } });
  open.push(() => unmount(mounted));
  flushSync();
}

const text = () => document.body.textContent!;
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label)!;

test("parseDeviceKey keeps the four members and refuses other keys", () => {
  const withPrivate = { ...KEY, ...JSON.parse('{"d":"secret","kid":"extra"}') };
  const withoutY = Object.fromEntries(Object.entries(KEY).filter(([name]) => name !== "y"));
  expect(parseDeviceKey(JSON.stringify(withPrivate))).toEqual({ key: KEY });
  expect("error" in parseDeviceKey("nope")).toBe(true);
  expect("error" in parseDeviceKey(JSON.stringify({ ...KEY, crv: "P-384" }))).toBe(true);
  expect(parseDeviceKey(JSON.stringify(withoutY))).toEqual({ error: 'The key needs the members "y".' });
});

test("a device lists its short fingerprint and one row for each node with sudo", async () => {
  show();
  await vi.waitFor(() => expect(text()).toContain("Pixel"));
  await vi.waitFor(() => expect(text()).toContain("abcd 1234 ef56 7890"));
  expect(text()).toContain("Box");
  expect(text()).toContain("applied");
  expect(text()).toContain("refused: bad key");
  expect(text()).toContain("missing");
});

test("nodeRows shows a change that is not done on a node, and the kids of the node otherwise", () => {
  const rows = nodeRows(overview.devices[0]!, overview, (id) => id);
  expect(rows.map((row) => row.text)).toEqual(["applied", "refused: bad key", "missing"]);
});

test("a device with no add change is judged by the kids that each node reported", () => {
  const device = { ...overview.devices[0]!, kid: "d-9" };
  const bare: DeviceOverview = {
    devices: [device],
    changes: [],
    nodes: {
      has: { authentik: true, devices: 1, kids: ["d-9"], node: "has" },
      lacks: { authentik: true, devices: 1, kids: ["d-2"], node: "lacks" },
      older: { authentik: true, devices: 1, node: "older" },
      none: null,
    },
  };
  expect(nodeRows(device, bare, (id) => id).map((row) => row.text)).toEqual(["applied", "missing", "unknown"]);
});

test("a waiting change shows as waiting while the node lacks the kid", () => {
  const waiting: DeviceOverview = {
    ...overview,
    changes: [{ ...ADD, state: "pending", perNode: { h1: "waiting", h2: "waiting" } }],
    nodes: { h1: { authentik: true, devices: 0, kids: [], node: "box" } },
  };
  expect(nodeRows(overview.devices[0]!, waiting, (id) => id).map((row) => row.text)).toEqual(["waiting"]);
});

test("a waiting add shows as waiting on a node whose host id differs from its node name", () => {
  const waiting: DeviceOverview = {
    ...overview,
    changes: [
      {
        ...ADD,
        state: "approved",
        nodes: ["pixel-node"],
        hosts: { "host-7": "pixel-node" },
        perNode: { "host-7": "waiting" },
      },
    ],
    nodes: { "host-7": { authentik: false, devices: 0, kids: [], node: "pixel-node" } },
  };
  expect(nodeRows(overview.devices[0]!, waiting, (id) => id).map((row) => row.text)).toEqual(["waiting"]);
});

test("a non-admin sees nothing and reads nothing", async () => {
  show(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toEqual([]);
  expect(text()).not.toContain("Pixel");
});

test("Add device shows the fingerprint in large type before it sends, then posts", async () => {
  show();
  await vi.waitFor(() => expect(text()).toContain("Pixel"));
  button("Add device").click();
  await vi.waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
  const name = document.querySelector<HTMLInputElement>("input[name=device-name]")!;
  name.value = "Tablet";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  const area = document.querySelector<HTMLTextAreaElement>("textarea")!;
  area.value = JSON.stringify(KEY);
  area.dispatchEvent(new Event("input", { bubbles: true }));
  // The vector key of the Go helper and the server: its short fingerprint is fixed.
  await vi.waitFor(() => expect(document.querySelector("[data-fingerprint]")?.textContent).toBe("a0a2 32c2 f194 a535"));
  expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
  button("Send for approval").click();
  await vi.waitFor(() => expect(calls.some((call) => call.startsWith("POST /api/sudo/devices "))).toBe(true));
  const post = calls.find((call) => call.startsWith("POST"))!;
  expect(post).toContain('"name":"Tablet"');
  expect(post).toContain('"x":"f83OJ3D2');
});

test("a browser that cannot hash shows why and cannot send", async () => {
  vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error("no subtle"));
  show();
  await vi.waitFor(() => expect(text()).toContain("Pixel"));
  button("Add device").click();
  await vi.waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
  const area = document.querySelector<HTMLTextAreaElement>("textarea")!;
  area.value = JSON.stringify(KEY);
  area.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(text()).toContain("cannot compute the fingerprint"));
  expect(document.querySelector("[data-fingerprint]")).toBeNull();
  expect(button("Send for approval").disabled).toBe(true);
  vi.restoreAllMocks();
});

test("a bad key shows its problem and cannot be sent", async () => {
  show();
  await vi.waitFor(() => expect(text()).toContain("Pixel"));
  button("Add device").click();
  await vi.waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
  const area = document.querySelector<HTMLTextAreaElement>("textarea")!;
  area.value = "{";
  area.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(text()).toContain("The key is not JSON."));
  expect(button("Send for approval").disabled).toBe(true);
});

test("a device pinned on a node shows as a card with a note, its nodes and Remove", async () => {
  overview.pinned = [
    {
      kid: "d-00000000000000aa",
      name: "Old phone",
      approver: "owner",
      fingerprint: "1122334455667788ff",
      hosts: ["h1"],
    },
  ];
  show();
  await vi.waitFor(() => expect(text()).toContain("Old phone"));
  const card = document.querySelector<HTMLElement>('[data-pinned="d-00000000000000aa"]')!;
  expect(card.textContent).toContain("Pinned on the node");
  expect(card.textContent).toContain("1122 3344 5566 7788");
  expect(card.textContent).toContain("Box");
  [...card.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Remove")!.click();
  await vi.waitFor(() => expect(text()).toContain("Remove Old phone?"));
  button("Remove device").click();
  await vi.waitFor(() => expect(calls).toContain("DELETE /api/sudo/devices/d-00000000000000aa"));
});

test("a hub without the pinned list shows the enrolled devices only", async () => {
  show();
  await vi.waitFor(() => expect(text()).toContain("Pixel"));
  expect(document.querySelector("[data-pinned]")).toBeNull();
});

test("Remove asks first and says to remove a lost phone on each node by hand", async () => {
  show();
  await vi.waitFor(() => expect(text()).toContain("Pixel"));
  button("Remove").click();
  await vi.waitFor(() => expect(text()).toContain("on each node by hand"));
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  button("Remove device").click();
  await vi.waitFor(() => expect(calls).toContain("DELETE /api/sudo/devices/d-1"));
});
