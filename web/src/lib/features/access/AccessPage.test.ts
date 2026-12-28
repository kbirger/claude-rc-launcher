// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import { SSH_KEY } from "../ssh/queries";
import { sudoResult, type SudoResult } from "../sudo/result";
import type { SudoLink } from "./link";
import AccessPageHarness from "./AccessPageHarness.svelte";
import { fakeBridge } from "../../../../test/fakebridge";

const GRANT = {
  id: "g1",
  nodeId: "node1",
  instanceId: "inst1",
  targetId: "nas",
  minutes: 30,
  test: false,
  state: "pending",
  requestedAt: 1,
};
const SUDO = {
  id: "s1",
  nodeId: "node1",
  requestId: "r1",
  instanceId: "inst1",
  createdAt: Date.now(),
  expiresAt: Date.now() + 5 * 60_000,
  link: "https://auth.example/authorize",
  nonce: "bm9uY2U",
  deviceOnly: false,
};
const CHANGE = {
  id: "c1",
  op: "device-add",
  device: {
    kid: "d-1",
    name: "Pixel",
    approver: "owner",
    key: JSON.parse(`{"crv":"P-256","kty":"EC","x":"a","y":"b"}`),
  },
  nodes: ["box"],
  hosts: { node1: "box" },
  nonce: "n",
  exp: 9_999_999_999,
  createdAt: 1,
  by: "owner",
  state: "pending",
  perNode: {},
  shortFingerprint: "abcd 1234 ef56 7890",
};

const open: Array<() => void> = [];
let status: { code: number; body: unknown };
let calls: string[];

beforeEach(() => {
  status = { code: 200, body: { setUp: true, method: "passphrase", nodes: [] } };
  calls = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    const path = String(url);
    calls.push(path);
    const body =
      path === "/api/ssh/status"
        ? status.body
        : path === "/api/ssh/grants"
          ? [GRANT]
          : path === "/api/sudo/devices"
            ? { devices: [], changes: [CHANGE], nodes: { node1: { authentik: true, devices: 0, node: "box" } } }
            : path === "/api/sudo/requests"
              ? [SUDO]
              : path === "/api/hosts" || path === "/api/ssh/targets" || path.endsWith("/instances")
                ? []
                : {};
    const code = path === "/api/ssh/status" ? status.code : 200;
    return new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show(
  canAdmin = true,
  extra: {
    sudoResult?: SudoResult;
    ondismisssudo?: () => void;
    grantId?: string;
    ongrantread?: () => void;
    sudoLink?: SudoLink;
    onsudolinkread?: () => void;
  } = {},
) {
  const client = createQueryClient();
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(AccessPageHarness, { target, props: { client, canAdmin, ...extra } });
  open.push(() => unmount(mounted));
  return client;
}

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label)!;
const text = () => document.body.textContent!;

test("an admin sees the sudo requests and the SSH requests, with no accordion", async () => {
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-sudo]")).not.toBeNull());
  await vi.waitFor(() => expect(document.querySelector("[data-grant]")).not.toBeNull());
  expect(text()).toContain("Access requests");
  expect(text()).toContain("SSH requests");
  expect(document.querySelector('[data-slot="accordion"]')).toBeNull();
});

test("a user who is not an admin never reads the sudo route", async () => {
  show(false);
  await vi.waitFor(() => expect(document.querySelector("[data-grant]")).not.toBeNull());
  expect(calls).not.toContain("/api/sudo/requests");
});

test("Approve opens the approval, and a failed status refetch keeps it", async () => {
  const client = show();
  await vi.waitFor(() => expect(button("Approve")).toBeDefined());
  button("Approve").click();
  await vi.waitFor(() => expect(text()).toContain("claimed by the session"));
  status = { code: 500, body: {} };
  await client.refetchQueries({ queryKey: [...SSH_KEY, "status"] });
  flushSync();
  expect(client.getQueryState([...SSH_KEY, "status"])?.status).toBe("error");
  expect(text()).toContain("claimed by the session");
});

test("the link of a notification opens the approval of its pending request, and the page drops the link", async () => {
  const ongrantread = vi.fn();
  show(true, { grantId: "g1", ongrantread });
  await vi.waitFor(() => expect(text()).toContain("claimed by the session"));
  expect(ongrantread).toHaveBeenCalled();
});

test("the link of a request that is gone opens nothing, and the page still drops the link", async () => {
  const ongrantread = vi.fn();
  show(true, { grantId: "other", ongrantread });
  await vi.waitFor(() => expect(ongrantread).toHaveBeenCalled());
  expect(text()).not.toContain("claimed by the session");
});

test("without SSH setup, the sudo requests show with a link to set it up", async () => {
  status = { code: 200, body: { setUp: false, nodes: [] } };
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-sudo]")).not.toBeNull());
  await vi.waitFor(() => expect(text()).toContain("Set up SSH access"));
  const link = [...document.querySelectorAll("a")].find((item) => item.textContent?.trim() === "Set up SSH access")!;
  expect(link.getAttribute("href")).toBe("/settings/ssh");
  expect(document.querySelector("[data-grant]")).toBeNull();
});

test("a sudo result shows its text, and Dismiss calls ondismisssudo", async () => {
  const ondismisssudo = vi.fn();
  show(true, { sudoResult: sudoResult("approved")!, ondismisssudo });
  await vi.waitFor(() => expect(text()).toContain("Request approved: The command will now run."));
  button("Dismiss").click();
  expect(ondismisssudo).toHaveBeenCalledTimes(1);
});

test("a failed sudo result shows as an error", async () => {
  show(true, { sudoResult: sudoResult("gone")! });
  await vi.waitFor(() =>
    expect(text()).toContain("Request not approved: The requesting session has ended or is missing."),
  );
  expect(document.querySelector('[data-slot="alert"]')?.className).toContain("destructive");
});

test("an admin sees a pending device change in its own block, a user does not", async () => {
  show();
  await vi.waitFor(() => expect(document.querySelector("[data-change]")).not.toBeNull());
  expect(text()).toContain("This lets the device approve every sudo command on these nodes");
  expect(document.querySelectorAll("[data-sudo]").length).toBe(1);
});

test("a user who is not an admin never reads the devices route", async () => {
  show(false);
  await vi.waitFor(() => expect(document.querySelector("[data-grant]")).not.toBeNull());
  expect(calls).not.toContain("/api/sudo/devices");
});

describe("inside the app shell", () => {
  let remove: () => void = () => {};

  afterEach(() => remove());

  test("a joined phone approves a row with its own key, and the sheet stays the other way", async () => {
    const bridge = fakeBridge({
      phone: { ok: true, value: { joined: true, push: true, keyStore: "tee", sudoSigner: false } },
      approve: { ok: true, value: "done" },
    });
    remove = bridge.install();
    show();
    await vi.waitFor(() => expect(button("Approve with this phone")).toBeDefined());
    expect(button("Other way")).toBeDefined();
    button("Approve with this phone")!.click();
    await vi.waitFor(() => expect(bridge.sent.map((message) => message.type)).toContain("approve"));
    expect(bridge.sent.find((message) => message.type === "approve")).toMatchObject({ kind: "ssh", requestId: "g1" });
    expect(text()).not.toContain("claimed by the session");
  });

  test("a phone that is a sudo device approves a sudo request and a device change with its own key", async () => {
    const bridge = fakeBridge({
      phone: { ok: true, value: { joined: false, push: true, keyStore: "tee", sudoSigner: true } },
      approve: { ok: true, value: "done" },
    });
    remove = bridge.install();
    show();
    const phoneButton = (row: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(`${row} button`)].find(
        (item) => item.textContent?.trim() === "Approve with this phone",
      );
    await vi.waitFor(() => expect(phoneButton("[data-sudo]")).toBeDefined());
    phoneButton("[data-sudo]")!.click();
    await vi.waitFor(() =>
      expect(bridge.sent.find((message) => message.type === "approve")).toMatchObject({
        kind: "sudo",
        requestId: "s1",
      }),
    );
    await vi.waitFor(() => expect(phoneButton("[data-change]")?.disabled).toBe(false));
    phoneButton("[data-change]")!.click();
    await vi.waitFor(() =>
      expect(bridge.sent.filter((message) => message.type === "approve").at(-1)).toMatchObject({
        kind: "device-change",
        requestId: "c1",
      }),
    );
    expect(document.querySelector("[data-grant] button")?.textContent).not.toContain("this phone");
  });

  test("a phone that is no sudo device approves with authentik in a Chrome tab, not in the web view", async () => {
    const bridge = fakeBridge({
      phone: { ok: true, value: { joined: true, push: true, keyStore: "tee", sudoSigner: false } },
      browserStep: { ok: true, value: "done" },
    });
    remove = bridge.install();
    show();
    const stepButton = (row: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(`${row} button`)].find(
        (item) => item.textContent?.trim() === "Approve with authentik",
      );
    await vi.waitFor(() => expect(stepButton("[data-sudo]")).toBeDefined());
    expect(document.querySelector("[data-sudo]")!.textContent).not.toContain("Approve with this phone");
    expect(document.querySelector("[data-sudo] a")).toBeNull();
    stepButton("[data-sudo]")!.click();
    await vi.waitFor(() =>
      expect(bridge.sent.find((message) => message.type === "browserStep")).toMatchObject({ path: "/sudo/open/s1" }),
    );
    await vi.waitFor(() => expect(stepButton("[data-change]")?.disabled).toBe(false));
    stepButton("[data-change]")!.click();
    await vi.waitFor(() =>
      expect(bridge.sent.filter((message) => message.type === "browserStep").at(-1)).toMatchObject({
        path: "/sudo/open/c1",
      }),
    );
  });

  test("the add of this phone says so, and this phone cannot approve it", async () => {
    remove = fakeBridge({
      phone: { ok: true, value: { joined: true, push: true, keyStore: "tee", sudoSigner: true, kid: "d-1" } },
    }).install();
    show();
    await vi.waitFor(() => expect(document.querySelector("[data-change] [data-own]")).not.toBeNull());
    expect(document.querySelector("[data-change]")!.textContent).not.toContain("Approve with this phone");
    expect(document.querySelector("[data-change]")!.textContent).toContain("Approve with authentik");
  });

  const setupNotice = () => document.querySelector("[data-phone-setup]");

  test("a phone that has not joined says so, and keeps the plain Approve when the hub has a passphrase", async () => {
    remove = fakeBridge({
      phone: { ok: true, value: { joined: false, push: false, keyStore: "none", sudoSigner: false } },
    }).install();
    show();
    await vi.waitFor(() => expect(setupNotice()).not.toBeNull());
    expect(setupNotice()!.querySelector("a")?.getAttribute("href")).toBe("/settings/phone-app");
    await vi.waitFor(() => expect(button("Approve")).toBeDefined());
    expect(button("Approve with this phone")).toBeUndefined();
  });

  test("with passkeys only, a phone that has not joined gets no Approve, and a notification opens no sheet", async () => {
    status = { code: 200, body: { setUp: true, method: "prf", nodes: [] } };
    remove = fakeBridge({
      phone: { ok: true, value: { joined: false, push: false, keyStore: "none", sudoSigner: false } },
    }).install();
    const ongrantread = vi.fn();
    show(true, { grantId: "g1", ongrantread });
    await vi.waitFor(() => expect(ongrantread).toHaveBeenCalled());
    await vi.waitFor(() => expect(button("Deny")).toBeDefined());
    expect(setupNotice()).not.toBeNull();
    expect(button("Approve")).toBeUndefined();
    expect(text()).not.toContain("claimed by the session");
  });

  test("an app that does not answer is no reason to say that the phone is not set up", async () => {
    remove = fakeBridge({ phone: { ok: false, error: "busy" } }).install();
    show();
    await vi.waitFor(() => expect(button("Approve")).toBeDefined());
    expect(setupNotice()).toBeNull();
  });

  test("Approve on a sudo notification goes straight to the phone's own prompt", async () => {
    const bridge = fakeBridge({
      phone: { ok: true, value: { joined: true, push: true, keyStore: "tee", sudoSigner: true } },
      approve: { ok: true, value: "done" },
    });
    remove = bridge.install();
    const onsudolinkread = vi.fn();
    show(true, { sudoLink: { kind: "sudo", id: "s1" }, onsudolinkread });
    await vi.waitFor(() =>
      expect(bridge.sent.find((message) => message.type === "approve")).toMatchObject({
        kind: "sudo",
        requestId: "s1",
      }),
    );
    expect(onsudolinkread).toHaveBeenCalledTimes(1);
  });

  test("Approve on a device change notification, on a phone that is no sudo device, opens authentik in Chrome", async () => {
    const bridge = fakeBridge({
      phone: { ok: true, value: { joined: true, push: true, keyStore: "tee", sudoSigner: false } },
      browserStep: { ok: true, value: "done" },
    });
    remove = bridge.install();
    show(true, { sudoLink: { kind: "device-change", id: "c1" } });
    await vi.waitFor(() =>
      expect(bridge.sent.find((message) => message.type === "browserStep")).toMatchObject({ path: "/sudo/open/c1" }),
    );
  });

  test("a sudo link of a request that ended opens nothing, and the link is still read", async () => {
    const bridge = fakeBridge({
      phone: { ok: true, value: { joined: true, push: true, keyStore: "tee", sudoSigner: true } },
    });
    remove = bridge.install();
    const onsudolinkread = vi.fn();
    show(true, { sudoLink: { kind: "sudo", id: "gone" }, onsudolinkread });
    await vi.waitFor(() => expect(onsudolinkread).toHaveBeenCalled());
    expect(bridge.sent.some((message) => message.type === "approve" || message.type === "browserStep")).toBe(false);
  });

  test("the link of a notification goes to the phone's prompt, not the sheet", async () => {
    const bridge = fakeBridge({
      phone: { ok: true, value: { joined: true, push: true, keyStore: "tee", sudoSigner: false } },
      approve: { ok: true, value: "denied" },
    });
    remove = bridge.install();
    const ongrantread = vi.fn();
    show(true, { grantId: "g1", ongrantread });
    await vi.waitFor(() => expect(ongrantread).toHaveBeenCalled());
    await vi.waitFor(() => expect(bridge.sent.some((message) => message.type === "approve")).toBe(true));
    expect(text()).not.toContain("claimed by the session");
  });
});

test("in a browser there is no phone button", async () => {
  show();
  await vi.waitFor(() => expect(button("Approve")).toBeDefined());
  expect(button("Approve with this phone")).toBeUndefined();
});
