// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import type { TreeKey, TreeUpdate } from "./api";
import ProcessTreeDialogHarness from "./ProcessTreeDialogHarness.svelte";

type Stream = { key: TreeKey; send: (update: TreeUpdate) => void; stop: ReturnType<typeof vi.fn> };
const streams = vi.hoisted(() => [] as Stream[]);
vi.mock("../../realtime/processtree", () => ({
  connectProcessTree: (key: TreeKey, send: Stream["send"]) => {
    const stop = vi.fn();
    streams.push({ key, send, stop });
    return stop;
  },
}));

const open: Array<() => void> = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
  streams.length = 0;
});

function show() {
  const harness = mount(ProcessTreeDialogHarness, { target: document.body });
  open.push(() => unmount(harness));
  flushSync();
  return harness;
}

const send = (update: TreeUpdate, index = streams.length - 1) => {
  streams[index]!.send(update);
  flushSync();
};

const text = () => document.body.textContent ?? "";
// claude (the session process), under it node with one child, and sh.
const ok = (extra: Partial<TreeUpdate> = {}): TreeUpdate => ({
  status: "ok",
  processes: [
    { pid: 1, ppid: 0, name: "claude", bytes: 104857600, total: 178257920 },
    { pid: 2, ppid: 1, name: "node", target: "server.js", bytes: 52428800, total: 62914560 },
    { pid: 3, ppid: 2, name: "esbuild", bytes: 10485760, total: 10485760 },
    { pid: 4, ppid: 1, name: "sh", bytes: 10485760, total: 10485760 },
  ],
  ...extra,
});
const rows = () => [...document.body.querySelectorAll("[data-process]")].map((row) => row.getAttribute("data-process"));
const totalLine = () => document.body.querySelector("[data-total-line]");

const toggle = (pid: number) => {
  document.body.querySelector<HTMLButtonElement>(`[data-process="${String(pid)}"] button`)!.click();
  flushSync();
};

test("the stream opens with the dialog and closes with it, and a new open starts empty", () => {
  const harness = show();
  expect(streams.map((stream) => stream.key)).toEqual([{ host: "h", instance: "i", session: "s1" }]);
  expect(text()).toContain("Loading processes...");
  send(ok());
  toggle(2);
  expect(rows()).toEqual(["2", "3", "4"]);
  harness.setOpen(false);
  flushSync();
  expect(streams[0]!.stop).toHaveBeenCalledTimes(1);
  harness.setOpen(true);
  flushSync();
  expect(streams).toHaveLength(2);
  expect(rows()).toEqual([]);
  expect(text()).toContain("Loading processes...");
  // The new open starts with all branches closed again.
  send(ok());
  expect(rows()).toEqual(["2", "4"]);
});

test("the session process is a total line above the tree, and only its children show at first", () => {
  show();
  send(ok());
  const line = totalLine()!.textContent!.replace(/\s+/g, " ");
  expect(line).toContain("Total (claude)");
  expect(line).toContain("100 MB");
  expect(line).toContain("170 MB");
  expect(rows()).toEqual(["2", "4"]);
});

test("a session process without children has a total line and no rows", () => {
  show();
  send(ok({ processes: [{ pid: 1, ppid: 0, name: "claude", bytes: 1048576, total: 1048576 }] }));
  expect(totalLine()).not.toBeNull();
  expect(rows()).toEqual([]);
});

test("the dialog hangs from the top, so a branch that opens grows it downwards only", () => {
  show();
  send(ok());
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.classList.contains("translate-y-0")).toBe(true);
  expect(dialog.classList.contains("-translate-y-1/2")).toBe(false);
  expect(dialog.classList.contains("top-1/2")).toBe(false);
});

test("closing a branch keeps the room that holds the scroll position", () => {
  show();
  send(ok());
  toggle(2);
  const content = document.body.querySelector<HTMLElement>("[data-tree-content]")!;
  const scroller = content.parentElement!;
  const sizes = { scrollTop: 40, scrollLeft: 60, clientHeight: 300, clientWidth: 320 };
  for (const [name, value] of Object.entries(sizes)) Object.defineProperty(scroller, name, { value });
  toggle(2);
  expect(content.style.minHeight).toBe("340px");
  expect(content.style.minWidth).toBe("380px");
});

test("a skeleton shows while the processes load, and goes when they arrive", () => {
  show();
  const skeleton = () => document.body.querySelectorAll('[data-slot="rows-skeleton-row"]');
  expect(skeleton().length).toBeGreaterThan(0);
  send(ok());
  expect(skeleton()).toHaveLength(0);
  send({ status: "offline" });
  expect(skeleton()).toHaveLength(0);
});

test("a wide tree scrolls sideways, with its header, and cuts no name or target", () => {
  show();
  send(ok());
  const row = document.body.querySelector('[data-process="2"]')!;
  const scroller = row.closest(".overflow-auto")!;
  expect(scroller.textContent).toContain("Own");
  expect(scroller.firstElementChild!.className).toContain("w-max");
  expect(scroller.firstElementChild!.className).toContain("min-w-full");
  expect(row.innerHTML).not.toContain("truncate");
  // The numbers stay at the right edge while the names scroll: header, total line and each row.
  const pinned = [...scroller.querySelectorAll(".sticky.right-0")].map((cell) =>
    cell.textContent?.replace(/\s+/g, " "),
  );
  expect(pinned).toHaveLength(4);
  expect(pinned[0]).toContain("Total");
  expect(pinned[1]).toContain("170 MB");
  expect(pinned[2]).toContain("60 MB");
});

test("a branch row and a leaf row have the same layout, so Own, Total and the names line up", () => {
  show();
  send(ok());
  const inner = (pid: number) => document.body.querySelector(`[data-process="${String(pid)}"] > div`)!;
  expect(inner(2).className).toBe(inner(4).className);
  expect(inner(2).className).toContain("gap-2");
  const button = inner(2).querySelector("button")!;
  const spacer = inner(4).querySelector("span[aria-hidden='true']")!;
  expect(button.className).toContain("size-7");
  expect(spacer.className).toContain("w-7");
});

test("a row shows name, target, own memory and total", () => {
  show();
  send(ok());
  const first = document.body.querySelector('[data-process="2"]')!.textContent!;
  expect(first).toContain("node");
  expect(first).toContain("server.js");
  expect(first).toContain("50 MB");
  expect(first).toContain("60 MB");
  expect(text()).toContain("Own");
  expect(text()).toContain("Total");
  expect(text()).not.toContain("Only the largest processes are shown.");
  send(ok({ truncated: true }));
  expect(text()).toContain("Only the largest processes are shown.");
});

test.each([
  ["ended", "This session no longer runs."],
  ["offline", "The node is offline."],
  ["unsupported", "Update this node to see processes."],
  ["busy", "This node has too many open process trees."],
  ["error", "The node could not read the processes."],
  ["loading", "Loading processes..."],
] as const)("a %s update shows its text and removes the tree", (status, message) => {
  show();
  send(ok());
  send({ ...ok(), status });
  expect(text()).toContain(message);
  expect(rows()).toEqual([]);
  expect(totalLine()).toBeNull();
});

test("an opened branch stays open after an update", () => {
  show();
  send(ok());
  toggle(2);
  expect(rows()).toEqual(["2", "3", "4"]);
  send(ok({ scannedAt: "later" }));
  expect(rows()).toEqual(["2", "3", "4"]);
});

test("another session gets its own stream, and the old tree and late events are gone", () => {
  const harness = show();
  send(ok());
  harness.setSession("s2");
  flushSync();
  expect(streams[0]!.stop).toHaveBeenCalledTimes(1);
  expect(streams[1]!.key.session).toBe("s2");
  expect(rows()).toEqual([]);
  send(ok(), 0);
  expect(rows()).toEqual([]);
});
