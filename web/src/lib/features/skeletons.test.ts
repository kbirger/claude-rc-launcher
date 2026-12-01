// @vitest-environment jsdom
import { flushSync, mount, unmount, type Component } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import SkeletonViewHarness from "./SkeletonViewHarness.svelte";
import InstanceLogs from "./instances/InstanceLogs.svelte";
import InstanceList from "./instances/InstanceList.svelte";
import BlockedList from "./permissions/BlockedList.svelte";
import PermissionsPage from "./permissions/PermissionsPage.svelte";
import FileBrowser from "./sessions/FileBrowser.svelte";
import FilePreview from "./sessions/FilePreview.svelte";
import GlobalSessionList from "./sessions/GlobalSessionList.svelte";
import TouchedList from "./sessions/TouchedList.svelte";
import GrantList from "./ssh/GrantList.svelte";
import TargetList from "./ssh/TargetList.svelte";
import ReleaseNotes from "./updates/ReleaseNotes.svelte";
import UpdateHistory from "./updates/UpdateHistory.svelte";

// Every answer waits for the gate, so a test sees the view while its first answer is pending and again after the answer.
const gate = vi.hoisted(() => {
  const state = { wait: Promise.resolve(), release: () => {} };
  return {
    state,
    reset() {
      state.wait = new Promise<void>((resolve) => (state.release = resolve));
    },
    after: async <T>(value: T): Promise<T> => {
      await state.wait;
      return value;
    },
  };
});

vi.mock("../realtime/sessions", () => ({ connectSessions: () => () => {} }));
vi.mock("./sessions/api", async (orig) => ({
  ...(await orig<typeof import("./sessions/api")>()),
  listAllSessions: () => gate.after({ sessions: [], hosts: [] }),
  getTouched: () => gate.after([]),
  listFiles: () => gate.after({ path: "", parent: null, entries: [] }),
  getPreview: () => gate.after({ name: "a.txt", size: 5, kind: "text", text: "hello" }),
}));
vi.mock("./instances/api", async (orig) => ({
  ...(await orig<typeof import("./instances/api")>()),
  listInstances: () => gate.after([]),
  getInstanceSettingsHelp: () => gate.after(null),
  getLogs: () => gate.after("the log text"),
}));
vi.mock("./ssh/api", async (orig) => ({
  ...(await orig<typeof import("./ssh/api")>()),
  listTargets: () => gate.after([]),
  listGrants: () => gate.after([]),
}));
vi.mock("./permissions/api", async (orig) => ({
  ...(await orig<typeof import("./permissions/api")>()),
  getBlocked: () => gate.after([]),
  getUserPermissions: () => gate.after({ layers: [] }),
}));
vi.mock("./updates/api", async (orig) => ({
  ...(await orig<typeof import("./updates/api")>()),
  getHistory: () => gate.after({}),
  getReleaseNotes: () =>
    gate.after({
      complete: true,
      releases: [
        { version: "0.24.0", name: "0.24.0", body: "", url: "https://x.test", publishedAt: "2026-11-12T10:00:00Z" },
      ],
    }),
}));

const open: Array<() => void> = [];
beforeEach(() => gate.reset());
afterEach(() => {
  gate.state.release();
  for (const item of open.splice(0)) item();
  document.body.innerHTML = "";
});

function show(view: unknown, props: Record<string, unknown>) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(SkeletonViewHarness, {
    target,
    props: { client: createQueryClient(), view: view as Component<Record<string, unknown>>, props },
  });
  open.push(() => unmount(mounted));
  flushSync();
  return target;
}

const now = Date.parse("2026-11-12T11:00:00Z");
const session = { host: "h", instance: "i", session: "s", now };
const views = [
  {
    name: "GlobalSessionList",
    view: GlobalSessionList,
    props: { hosts: [], nodes: [], host: "", instance: "", now, ontoggle: () => {}, onclear: () => {} },
    label: "Loading sessions...",
    shape: '[data-slot="card-skeleton"]',
    content: "No sessions yet.",
  },
  {
    name: "InstanceList",
    view: InstanceList,
    props: { host: "h" },
    label: "Loading instances...",
    shape: '[data-slot="card-skeleton"]',
    content: "No running instances.",
  },
  {
    name: "TargetList",
    view: TargetList,
    props: {},
    label: "Loading targets...",
    shape: '[data-slot="rows-skeleton-row"]',
    content: "No targets yet.",
  },
  {
    name: "GrantList",
    view: GrantList,
    props: { onapprove: () => {} },
    label: "Loading requests...",
    shape: '[data-slot="rows-skeleton-row"]',
    content: "No requests yet.",
  },
  {
    name: "BlockedList",
    view: BlockedList,
    props: { host: "h", instance: "i", session: "s", now },
    label: "Loading blocked calls...",
    shape: '[data-slot="rows-skeleton-row"]',
    content: "Nothing was blocked in this session.",
  },
  {
    name: "PermissionsPage",
    view: PermissionsPage,
    props: { host: "h", instance: "i" },
    label: "Loading permissions...",
    shape: '[data-slot="rows-skeleton-row"]',
    content: "No permission rules in these files.",
  },
  {
    name: "UpdateHistory",
    view: UpdateHistory,
    props: {},
    label: "Loading the update history...",
    shape: '[data-slot="rows-skeleton-row"]',
    content: "No finished updates yet.",
  },
  {
    name: "TouchedList",
    view: TouchedList,
    props: { ...session, root: "/proj" },
    label: "Loading files...",
    shape: '[data-slot="rows-skeleton-row"]',
    content: "Claude has not written or edited a file in this session.",
  },
  {
    name: "FileBrowser",
    view: FileBrowser,
    props: { ...session, path: "", hidden: false },
    label: "Loading folder...",
    shape: '[data-slot="rows-skeleton-row"]',
    content: "This folder is empty.",
  },
  {
    name: "FilePreview",
    view: FilePreview,
    props: { host: "h", instance: "i", session: "s", file: "a.txt", abs: false, back: "/" },
    label: "Loading file...",
    shape: "[data-line]",
    content: "hello",
  },
  {
    name: "InstanceLogs",
    view: InstanceLogs,
    props: { host: "h", id: "i" },
    label: "Loading logs...",
    shape: "[data-line]",
    content: "the log text",
  },
  {
    name: "ReleaseNotes",
    view: ReleaseNotes,
    props: {
      entry: {
        host: "local",
        startedAt: "2026-11-13T10:00:00Z",
        startedBy: "t",
        from: "0.22.0",
        to: "0.24.0",
        status: "updated",
      },
    },
    label: "Loading the release notes...",
    shape: "[data-line]",
    content: "No notes.",
  },
];

for (const { name, view, props, label, shape, content } of views) {
  test(`${name} shows a skeleton while the first answer is pending`, () => {
    const target = show(view, props);
    const status = target.querySelector('[role="status"][aria-busy="true"]')!;
    expect(status.querySelector(".sr-only")!.textContent).toBe(label);
    expect(target.querySelectorAll(shape).length).toBeGreaterThan(0);
    expect(target.textContent).not.toContain(content);
  });

  test(`${name} replaces the skeleton with the content after the answer`, async () => {
    const target = show(view, props);
    gate.state.release();
    await vi.waitFor(() => {
      flushSync();
      expect(target.textContent).toContain(content);
    });
    expect(target.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
    expect(target.querySelector('[data-slot="skeleton"]')).toBeNull();
  });
}
