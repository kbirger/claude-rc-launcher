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
const ok = (extra: Partial<TreeUpdate> = {}): TreeUpdate => ({
  status: "ok",
  processes: [
    { pid: 1, ppid: 0, name: "claude", bytes: 104857600, total: 157286400 },
    { pid: 2, ppid: 1, name: "node", target: "server.js", bytes: 52428800, total: 52428800 },
  ],
  ...extra,
});
const rows = () => [...document.body.querySelectorAll("[data-process]")].map((row) => row.getAttribute("data-process"));

test("the stream opens with the dialog and closes with it, and a new open starts empty", () => {
  const harness = show();
  expect(streams.map((stream) => stream.key)).toEqual([{ host: "h", instance: "i", session: "s1" }]);
  expect(text()).toContain("Loading processes...");
  send(ok());
  expect(rows()).toEqual(["1", "2"]);
  harness.setOpen(false);
  flushSync();
  expect(streams[0]!.stop).toHaveBeenCalledTimes(1);
  harness.setOpen(true);
  flushSync();
  expect(streams).toHaveLength(2);
  expect(rows()).toEqual([]);
  expect(text()).toContain("Loading processes...");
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
  // The numbers stay at the right edge while the names scroll, in the header too.
  const pinned = [...scroller.querySelectorAll(".sticky.right-0")].map((cell) =>
    cell.textContent?.replace(/\s+/g, " "),
  );
  expect(pinned).toHaveLength(3);
  expect(pinned[0]).toContain("Total");
  expect(pinned[2]).toContain("50 MB");
});

test("a branch row and a leaf row have the same layout, so Own, Total and the names line up", () => {
  show();
  send(ok());
  const inner = (pid: number) => document.body.querySelector(`[data-process="${String(pid)}"] > div`)!;
  expect(inner(1).className).toBe(inner(2).className);
  expect(inner(1).className).toContain("gap-2");
  const button = inner(1).querySelector("button")!;
  const spacer = inner(2).querySelector("span[aria-hidden='true']")!;
  expect(button.className).toContain("size-7");
  expect(spacer.className).toContain("w-7");
});

test("a row shows name, target, own memory and total", () => {
  show();
  send(ok());
  const first = document.body.querySelector('[data-process="1"]')!.textContent!;
  expect(first).toContain("claude");
  expect(first).toContain("100 MB");
  expect(first).toContain("150 MB");
  expect(document.body.querySelector('[data-process="2"]')!.textContent).toContain("server.js");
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
});

test("a closed branch stays closed after an update", () => {
  show();
  send(ok());
  document.body.querySelector<HTMLButtonElement>('[data-process="1"] button')!.click();
  flushSync();
  expect(rows()).toEqual(["1"]);
  send(ok({ scannedAt: "later" }));
  expect(rows()).toEqual(["1"]);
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
