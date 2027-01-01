// @vitest-environment jsdom
import { QueryClient } from "@tanstack/svelte-query";
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import type { HostInfo } from "../hosts";
import type { AllSessions, GlobalSession } from "./api";
import { ApiError } from "../../shared/http";
import { shortDate } from "./format";
import Harness from "./GlobalSessionListHarness.svelte";

const watchTree = vi.hoisted(() => vi.fn(() => () => undefined));
vi.mock("../../realtime/processtree", () => ({ connectProcessTree: watchTree }));

const release = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn(() => release));
vi.mock("../../realtime/sessions", () => ({ connectSessions: connect }));
const startBackground = vi.hoisted(() => vi.fn());
const stopSession = vi.hoisted(() => vi.fn());
vi.mock("./api", async (orig) => ({ ...(await orig<typeof import("./api")>()), startBackground, stopSession }));

const hosts: HostInfo[] = [
  { id: "local", name: "hub", status: "ok" },
  { id: "nas", name: "Basement NAS", status: "ok" },
];
const row = (id: string, host: string, over: Partial<GlobalSession> = {}, inst = "0123456789ab"): GlobalSession => ({
  id,
  root: "/work/proj",
  name: `title-${id}`,
  startedAt: "2026-11-19T10:00:00.000Z",
  lastActiveAt: "2026-11-19T10:00:00.000Z",
  instance: { id: inst, name: `inst-${inst.slice(0, 2)}`, path: "/p", state: "active" },
  host: { id: host, name: host === "local" ? "hub" : "Basement NAS" },
  ...over,
});
const status = (id: string, text: AllSessions["hosts"][number]["status"], error?: string) => ({
  id,
  name: id === "local" ? "hub" : "Basement NAS",
  status: text,
  ...(error ? { error } : {}),
});

const open: Array<() => void> = [];
afterEach(() => {
  for (const url of open.splice(0)) url();
  document.body.innerHTML = "";
  sessionStorage.clear();
  connect.mockClear();
  release.mockClear();
  startBackground.mockReset();
  stopSession.mockReset();
  watchTree.mockClear();
});

function show(
  data: AllSessions | undefined,
  props: Partial<ComponentProps<typeof Harness>> = {},
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  if (data) client.setQueryData(["all-sessions"], data);
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(Harness, { target, props: { client, hosts, ...props } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

const INST = "bbbbbbbbbbbb";

/** The list of one instance: it reads the all-sessions cache and keeps the rows of that host and instance only. */
function showOne(
  data: AllSessions | undefined,
  props: Partial<ComponentProps<typeof Harness>> = {},
  instances: unknown[] | undefined = [{ id: INST, path: "/p", name: "inst-bb", state: "active", startedAt: null }],
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) client.setQueryData(["all-sessions"], data);
  if (instances) client.setQueryData(["instances", "local"], instances);
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(Harness, { target, props: { client, hosts, host: "local", instance: INST, ...props } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

/** Rows of the instance INST on "local", next to a row of another instance on "local" and a row of INST on "nas". */
const mixed = (mine: GlobalSession[], over: Partial<AllSessions> = {}): AllSessions => ({
  sessions: [...mine, row("other-inst", "local", {}, "cccccccccccc"), row("other-host", "nas", {}, INST)],
  hosts: [status("local", "ok"), status("nas", "ok")],
  ...over,
});
const titles = (item: HTMLElement) =>
  [...item.querySelectorAll("[data-session-title]")].map((event) => event.textContent);

test("shows sessions from all nodes, in node groups, with the running one first in its group", () => {
  const item = show({
    sessions: [
      row("old", "local", { lastActiveAt: "2026-11-01T00:00:00.000Z" }),
      row("nas1", "nas", { lastActiveAt: "2026-11-19T11:00:00.000Z" }),
      row("busy", "nas", { live: { status: "busy", remoteControl: false }, lastActiveAt: "2026-10-01T00:00:00.000Z" }),
    ],
    hosts: [status("local", "ok"), status("nas", "ok")],
  });
  expect(titles(item)).toEqual(["title-old", "title-busy", "title-nas1"]);
});

test("a row shows the node name and the instance name, and links to the session", () => {
  const item = show({ sessions: [row("11111111-2222-3333-4444-555555555555", "nas")], hosts: [status("nas", "ok")] });
  expect(item.textContent).toContain("Basement NAS");
  expect(item.textContent).toContain("inst-01");
  const left = item.querySelector("ul a") as HTMLAnchorElement;
  expect(left.getAttribute("href")).toBe(
    "/sessions?host=nas&instance=0123456789ab&session=11111111-2222-3333-4444-555555555555",
  );
});

test("a row shows a branch icon before a real branch name, and none for a detached HEAD", () => {
  const view = show({
    sessions: [row("a", "local", { branch: "feat/x" }), row("b", "local", { branch: "HEAD" }), row("c", "local")],
    hosts: [status("local", "ok")],
  });
  const marks = [...view.querySelectorAll("[data-session-branch]")];
  expect(marks).toHaveLength(1);
  expect(marks[0]!.firstElementChild?.tagName.toLowerCase()).toBe("svg");
  expect(marks[0]!.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  expect(marks[0]!.textContent?.trim()).toBe("feat/x");
});

test("a row with memory shows it in the detail line, and a row without memory shows none", () => {
  const view = show({
    sessions: [row("a", "local", { memory: 314572800 }), row("b", "local")],
    hosts: [status("local", "ok")],
  });
  const marks = [...view.querySelectorAll("[data-session-memory]")];
  // "Memory" is the word a screen reader hears, because the icon is hidden from it.
  expect(marks.map((mark) => mark.textContent?.replace(/\s+/g, " ").trim())).toEqual(["Memory 300 MB"]);
});

test("a long branch name stays on one line with an ellipsis, and the full name is the tooltip", () => {
  const branch = "worktree-bridge-cse_01Tgv7uxDju1TySYBFyK3ZMd-with-a-very-long-name";
  const view = show({ sessions: [row("a", "local", { branch })], hosts: [status("local", "ok")] });
  const text = view.querySelector("[data-session-branch] span");
  expect(text?.classList.contains("truncate")).toBe(true);
  expect(text?.getAttribute("title")).toBe(branch);
});

test("a row in a work tree shows only the icon, left of the branch icon", () => {
  const view = show({
    sessions: [row("a", "local", { root: "/p/.claude/worktrees/feat-x", branch: "feat/x" })],
    hosts: [status("local", "ok")],
  });
  const mark = view.querySelector('[data-session-worktree][role="img"]')!;
  expect(mark.getAttribute("aria-label")).toBe("Work tree");
  expect(mark.textContent?.trim()).toBe("");
  expect(mark.nextElementSibling?.matches("[data-session-branch]")).toBe(true);
  expect(view.textContent).not.toContain("feat-x");
});

test("a row in a work tree with no branch still shows the icon, and other rows do not", () => {
  const view = show({
    sessions: [row("a", "local", { root: "/p/.claude/worktrees/feat-x" }), row("b", "local")],
    hosts: [status("local", "ok")],
  });
  expect(view.querySelectorAll("[data-session-worktree]")).toHaveLength(1);
});

test("the branch has its own line, below the time", () => {
  const view = show({ sessions: [row("a", "local", { branch: "main" })], hosts: [status("local", "ok")] });
  const line = view.querySelector("[data-session-git]")!;
  expect(line.classList.contains("w-full")).toBe(true);
  expect(line.querySelector("[data-session-branch]")).not.toBeNull();
});

test("the node selection keeps only the rows of the selected nodes", () => {
  const item = show(
    { sessions: [row("a", "local"), row("b", "nas")], hosts: [status("local", "ok"), status("nas", "ok")] },
    { nodes: ["nas"] },
  );
  expect(titles(item)).toEqual(["title-b"]);
});

test("ticking a node in the node filter calls ontoggle", async () => {
  const ontoggle = vi.fn();
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] }, { ontoggle });

  const mouse = (el: Element, ...types: string[]) => {
    for (const type of types)
      el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", button: 0 }));
  };

  mouse(item.querySelector('button[aria-label="Filter by node"]')!, "pointerdown");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
  const el = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find((index) =>
    index.textContent?.includes("Basement NAS"),
  ) as HTMLElement;
  mouse(el, "pointermove", "pointerdown", "pointerup");
  el.click();
  await vi.waitFor(() => expect(ontoggle).toHaveBeenCalledWith("nas"));
});

test("the text filter matches the node name", () => {
  const item = show({
    sessions: [row("a", "local"), row("b", "nas")],
    hosts: [status("local", "ok"), status("nas", "ok")],
  });
  const input = item.querySelector("input[type=search]") as HTMLInputElement;
  input.value = "basement";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(titles(item)).toEqual(["title-b"]);
});

test("two sessions with the same id on two nodes both show", () => {
  const item = show({
    sessions: [row("same", "local"), row("same", "nas")],
    hosts: [status("local", "ok"), status("nas", "ok")],
  });
  expect(titles(item)).toEqual(["title-same", "title-same"]);
});

test("an offline node and an unavailable node appear in a notice and the other rows still show", () => {
  const three: HostInfo[] = [...hosts, { id: "old", name: "Old box", status: "ok" }];
  const item = show(
    {
      sessions: [row("a", "local")],
      hosts: [
        status("local", "ok"),
        { id: "nas", name: "Basement NAS", status: "offline", error: "unreachable" },
        { id: "old", name: "Old box", status: "unavailable" },
      ],
    },
    { hosts: three },
  );
  expect(titles(item)).toEqual(["title-a"]);
  expect(item.textContent).toContain("Basement NAS: not answering");
  expect(item.textContent).toContain("Old box: no session files on this node");
});

test("a node that is not in the selection gives no notice", () => {
  const item = show(
    { sessions: [row("a", "local")], hosts: [status("local", "ok"), status("nas", "offline", "unreachable")] },
    { nodes: ["local"] },
  );
  expect(item.textContent).not.toContain("not answering");
});

test("for one instance the heading names the instance and the node, and there is no node filter and no chip", () => {
  const item = showOne(mixed([row("b", "local", {}, INST)]));
  expect(titles(item)).toEqual(["title-b"]);
  expect(item.querySelector("h2")!.textContent!.trim()).toBe("Sessions: inst-bb on hub");
  expect(item.querySelector('button[aria-label="Filter by node"]')).toBeNull();
  expect(item.querySelector('a[aria-label="Remove instance filter"]')).toBeNull();
  expect(item.querySelector("input[type=search]")).not.toBeNull();
});

test("rows do not repeat the node and instance: the group headings name them", () => {
  const data = { sessions: [row("a", "local", {}, "aaaaaaaaaaaa")], hosts: [status("local", "ok")] };
  expect(show(data).querySelector("[data-session-where]")).toBeNull();
  expect(showOne(mixed([row("a", "local", {}, INST)])).querySelector("[data-session-where]")).toBeNull();
});

const groupButtons = (item: HTMLElement) =>
  [...item.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].filter((button) =>
    button.querySelector("[data-group-name]"),
  );
const countLine = (item: HTMLElement) => item.querySelector('p[aria-live="polite"]')!.textContent!.trim();
const nodeHeadings = (item: HTMLElement) =>
  [...item.querySelectorAll("[data-node-heading]")].map((el) => el.textContent!.trim());

test("groups: node headings follow the host order, instances sort by name", () => {
  const item = show({
    sessions: [
      row("n1", "nas", {}, "dddddddddddd"),
      row("l2", "local", {}, "020000000000"),
      row("l1", "local", {}, "010000000000"),
    ],
    hosts: [status("local", "ok"), status("nas", "ok")],
  });
  expect(nodeHeadings(item)).toEqual(["hub", "Basement NAS"]);
  expect(groupButtons(item).map((button) => button.querySelector("[data-group-name]")!.textContent)).toEqual([
    "inst-01",
    "inst-02",
    "inst-dd",
  ]);
  expect(titles(item)).toEqual(["title-l1", "title-l2", "title-n1"]);
});

test("one node: there is no node heading", () => {
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] }, { hosts: [hosts[0]!] });
  expect(nodeHeadings(item)).toEqual([]);
  expect(groupButtons(item)).toHaveLength(1);
});

test("running count: the heading counts the live rows and the total", () => {
  const item = show({
    sessions: [row("a", "local", { live: { status: "busy", remoteControl: true } }), row("b", "local")],
    hosts: [status("local", "ok")],
  });
  const button = groupButtons(item)[0]!;
  expect(button.querySelector("[data-group-running]")!.textContent!.trim()).toBe("1 running");
  expect(button.querySelector("[data-group-total]")!.textContent!.trim()).toBe("2");
});

test("running count: a collapsed group updates its count when a row starts", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] }, {}, client);
  groupButtons(item)[0]!.click();
  flushSync();
  client.setQueryData(["all-sessions"], {
    sessions: [row("a", "local", { live: { status: "busy", remoteControl: true } })],
    hosts: [status("local", "ok")],
  });
  flushSync();
  const button = groupButtons(item)[0]!;
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.querySelector("[data-group-running]")!.textContent!.trim()).toBe("1 running");
});

test("no running rows: the heading shows no running count", () => {
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] });
  expect(groupButtons(item)[0]!.querySelector("[data-group-running]")).toBeNull();
});

test("collapse: a click on the heading hides the cards and the choice is saved", () => {
  const data = {
    sessions: [row("a", "local"), row("b", "nas", {}, "dddddddddddd")],
    hosts: [status("local", "ok"), status("nas", "ok")],
  };
  const item = show(data);
  const button = groupButtons(item)[0]!;
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(button.getAttribute("aria-controls")!)).not.toBeNull();
  button.click();
  flushSync();
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(titles(item)).toEqual(["title-b"]);
  expect(JSON.parse(sessionStorage.getItem("claude-rc-session-groups")!)).toEqual(["local|0123456789ab"]);
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
  const again = show(data);
  expect(groupButtons(again)[0]!.getAttribute("aria-expanded")).toBe("false");
  expect(titles(again)).toEqual(["title-b"]);
});

const threeInstances = (): AllSessions => ({
  sessions: [
    row("a", "local", {}, "010000000000"),
    row("b", "local", {}, "020000000000"),
    row("c", "nas", {}, "dddddddddddd"),
  ],
  hosts: [status("local", "ok"), status("nas", "ok")],
});

test("instance filter: a ticked instance leaves only its group, and the count says so", async () => {
  const item = show(threeInstances());

  const mouse = (el: Element, ...types: string[]) => {
    for (const type of types)
      el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", button: 0 }));
  };

  mouse(item.querySelector('button[aria-label="Filter by instance"]')!, "pointerdown");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
  const el = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find((entry) =>
    entry.textContent?.includes("inst-02"),
  ) as HTMLElement;
  mouse(el, "pointermove", "pointerdown", "pointerup");
  el.click();
  await vi.waitFor(() => expect(titles(item)).toEqual(["title-b"]));
  expect(item.textContent).toContain("1 of 3 sessions");
  expect(JSON.parse(sessionStorage.getItem("claude-rc-instances")!)).toEqual(["local|020000000000"]);
});

test("instance filter: a saved choice applies at mount", () => {
  sessionStorage.setItem("claude-rc-instances", JSON.stringify(["nas|dddddddddddd"]));
  const item = show(threeInstances());
  expect(titles(item)).toEqual(["title-c"]);
  expect(item.querySelector('button[aria-label="Filter by instance"]')!.textContent).toContain("Instances: inst-dd");
});

test("stale instance selection: a saved instance with no sessions shows all rows", () => {
  sessionStorage.setItem("claude-rc-instances", JSON.stringify(["gone|zzzzzzzzzzzz"]));
  const item = show(threeInstances());
  expect(titles(item)).toEqual(["title-a", "title-b", "title-c"]);
  expect(countLine(item)).toBe("3 sessions");
});

test("node filter wins: a saved instance on a hidden node does not narrow the list", () => {
  sessionStorage.setItem("claude-rc-instances", JSON.stringify(["local|010000000000"]));
  const item = show(threeInstances(), { nodes: ["nas"] });
  expect(titles(item)).toEqual(["title-c"]);
});

test("a saved instance that is the only option left does not narrow the count", () => {
  sessionStorage.setItem("claude-rc-instances", JSON.stringify(["nas|dddddddddddd"]));
  const item = show(threeInstances(), { nodes: ["nas"] });
  expect(item.querySelector('button[aria-label="Filter by instance"]')).toBeNull();
  expect(titles(item)).toEqual(["title-c"]);
  expect(countLine(item)).toBe("1 session");
});

test("text filter with a collapsed group: the group goes away and the count is right", () => {
  const item = show(threeInstances());
  groupButtons(item)[0]!.click();
  flushSync();
  const input = item.querySelector<HTMLInputElement>('input[aria-label="Filter sessions"]')!;
  input.value = "title-c";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(groupButtons(item).map((button) => button.querySelector("[data-group-name]")!.textContent)).toEqual([
    "inst-dd",
  ]);
  expect(titles(item)).toEqual(["title-c"]);
  expect(countLine(item)).toBe("1 of 3 sessions");
});

test("one instance in the list: there is no Instances button", () => {
  const item = show({ sessions: [row("a", "local"), row("b", "local")], hosts: [status("local", "ok")] });
  expect(item.querySelector('button[aria-label="Filter by instance"]')).toBeNull();
});

test("one-instance page: no Instances button and no group heading", () => {
  const item = showOne(mixed([row("a", "local", {}, INST)]));
  expect(item.querySelector('button[aria-label="Filter by instance"]')).toBeNull();
  expect(groupButtons(item)).toHaveLength(0);
});

test("for one instance the node selection is ignored", () => {
  const item = showOne(mixed([row("a", "local", {}, INST)]), { nodes: ["nas"] });
  expect(titles(item)).toEqual(["title-a"]);
});

test("the Sessions page opens the stream at mount and releases it at unmount", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  show({ sessions: [], hosts: [] }, {}, client);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledWith(client);
  expect(release).not.toHaveBeenCalled();
  for (const url of open.splice(0)) url();
  expect(release).toHaveBeenCalledTimes(1);
});

test("the one-instance page shows only the rows of that host and instance from the cache", () => {
  const item = showOne(
    mixed([row("mine1", "local", {}, INST), row("mine2", "local", { lastActiveAt: "2026-11-19T11:00:00.000Z" }, INST)]),
  );
  expect(titles(item)).toEqual(["title-mine2", "title-mine1"]);
  expect(item.textContent).toContain("2 sessions");
});

test("the one-instance page shows the status notice of its host only", () => {
  const item = showOne(
    mixed([], { hosts: [status("local", "offline", "unreachable"), status("nas", "error", "boom")] }),
  );
  expect(item.textContent).toContain("hub: not answering");
  expect(item.textContent).not.toContain("boom");
  expect(item.textContent).not.toContain("No sessions yet.");
});

test("notice texts: unavailable, loading, offline, error", () => {
  const four: HostInfo[] = [
    { id: "a", name: "A", status: "ok" },
    { id: "b", name: "B", status: "ok" },
    { id: "c", name: "C", status: "ok" },
    { id: "d", name: "D", status: "ok" },
  ];
  const item = show(
    {
      sessions: [],
      hosts: [
        { id: "a", name: "A", status: "unavailable" },
        { id: "b", name: "B", status: "loading" },
        { id: "c", name: "C", status: "offline", error: "unreachable" },
        { id: "d", name: "D", status: "error", error: "host d: timeout" },
      ],
    },
    { hosts: four },
  );
  expect(item.textContent).toContain("A: no session files on this node");
  expect(item.textContent).toContain("B: loading");
  expect(item.textContent).toContain("C: not answering");
  expect(item.textContent).toContain("D: host d: timeout");
  expect(item.textContent!.toLowerCase()).not.toContain("update");
});

test("a failed read of the list shows the error", async () => {
  const real = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(JSON.stringify({ error: "hub: store gone" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
  );

  try {
    const item = showOne(undefined);
    await vi.waitFor(() => expect(item.textContent).toContain("hub: store gone"));
  } finally {
    globalThis.fetch = real;
  }
});

test("a failed refresh keeps the rows and shows no error", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] }, {}, client);
  const real = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(JSON.stringify({ error: "hub: store gone" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
  );

  try {
    await client.invalidateQueries({ queryKey: ["all-sessions"] });
    flushSync();
    expect(client.getQueryState(["all-sessions"])!.error).not.toBeNull();
    expect(titles(item)).toEqual(["title-a"]);
    expect(item.textContent).not.toContain("hub: store gone");
  } finally {
    globalThis.fetch = real;
  }
});

test("for one instance with no sessions the heading takes the instance name from the instance list", () => {
  const item = showOne(mixed([]));
  expect(item.querySelector("h2")!.textContent!.trim()).toBe("Sessions: inst-bb on hub");
  expect(item.textContent).toContain("No sessions yet.");
});

test("the heading says Sessions when no instance is chosen", () => {
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] });
  expect(item.querySelector("h2")!.textContent!.trim()).toBe("Sessions");
});

test("says no sessions yet when there are no rows and no notice", () => {
  const item = show({ sessions: [], hosts: [status("local", "ok")] });
  expect(item.textContent).toContain("No sessions yet.");
});

test("says that no session matches the filter", () => {
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] });
  const input = item.querySelector("input[type=search]") as HTMLInputElement;
  input.value = "zzz";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(item.textContent).toContain('No session matches "zzz".');
});

test("two nodes with the same name that both fail give two notices", () => {
  const same: HostInfo[] = [
    { id: "a", name: "box", status: "ok" },
    { id: "b", name: "box", status: "ok" },
  ];
  const item = show(
    {
      sessions: [],
      hosts: [
        { id: "a", name: "box", status: "offline", error: "unreachable" },
        { id: "b", name: "box", status: "offline", error: "unreachable" },
      ],
    },
    { hosts: same },
  );
  expect(item.textContent!.match(/box: not answering/g)).toHaveLength(2);
});

test("an address with an instance and no host shows no instance chip and no filter", () => {
  const item = show(
    {
      sessions: [row("a", "local", {}, "aaaaaaaaaaaa"), row("b", "local", {}, "bbbbbbbbbbbb")],
      hosts: [status("local", "ok")],
    },
    { host: "", instance: "bbbbbbbbbbbb" },
  );
  expect(item.querySelector("h2")!.textContent!.trim()).toBe("Sessions");
  expect(titles(item)).toHaveLength(2);
});

test("the filter bar sticks to the top on a phone, where the header is hidden, and under the header from 481 px", () => {
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] });
  const bar = item.querySelector("input[type=search]")!.closest(".sticky") as HTMLElement;
  expect(bar.className).toContain("top-[max(env(safe-area-inset-top),var(--header-h))]");
  expect(bar.className).not.toMatch(/(^|\s)top-\[61px\]/);
});

test("in pane mode the filter bar sticks at the top of the pane", () => {
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] }, { pane: true });
  const bar = item.querySelector("input[type=search]")!.closest(".sticky") as HTMLElement;
  expect(bar.classList.contains("top-0")).toBe(true);
  expect(bar.classList.contains("-mx-4")).toBe(false);
});

test("without pane mode the bar is as before", () => {
  const item = show({ sessions: [row("a", "local")], hosts: [status("local", "ok")] });
  const bar = item.querySelector("input[type=search]")!.closest(".sticky") as HTMLElement;
  expect(bar.className).toContain("top-[max(env(safe-area-inset-top),var(--header-h))]");
  expect(bar.classList.contains("-mx-4")).toBe(true);
});

test("the selected session has a ring", () => {
  const item = show(
    { sessions: [row("a", "local"), row("b", "local")], hosts: [status("local", "ok")] },
    { selected: "local|0123456789ab|b" },
  );
  const rings = [...item.querySelectorAll('[data-slot="entity-card"]')].map((card) =>
    card.classList.contains("ring-2"),
  );
  const names = titles(item);
  expect(rings.filter(Boolean)).toHaveLength(1);
  const cards = [...item.querySelectorAll('[data-slot="entity-card"]')];
  expect(cards[names.indexOf("title-b")].classList.contains("ring-2")).toBe(true);
});

const PLAY = "Start in background with Remote Control";
const RESTART = "Restart with Remote Control";
const STOP = "Stop this session";
const button = (item: ParentNode, label: string) =>
  item.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  flushSync();
};

const one = (over: Partial<GlobalSession> = {}) => ({
  sessions: [row("s1", "local", over)],
  hosts: [status("local", "ok")],
});

test("a writer sees play on an inactive session", async () => {
  startBackground.mockResolvedValue({ short: "s1" });
  const item = show(one(), { canWrite: true });
  expect(button(item, STOP)).toBeNull();
  button(item, PLAY)!.click();
  await settle();
  expect(startBackground).toHaveBeenCalledWith("local", "0123456789ab", "s1", false);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(item.querySelector('[role="alert"]')).toBeNull();
});

test("play on a live session asks first", async () => {
  startBackground.mockResolvedValue({ short: "s1" });
  const item = show(one({ live: { status: "idle", remoteControl: false } }), { canWrite: true });
  expect(button(item, PLAY)).toBeNull();
  button(item, RESTART)!.click();
  await settle();
  expect(startBackground).not.toHaveBeenCalled();
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain("Restart this session in the background?");
  expect(dialog.textContent).not.toContain("The session is busy now.");
  [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Cancel")!.click();
  await settle();
  expect(startBackground).not.toHaveBeenCalled();
  button(item, RESTART)!.click();
  await settle();
  [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Stop and restart")!.click();
  await settle();
  expect(startBackground).toHaveBeenCalledTimes(1);
  expect(startBackground).toHaveBeenCalledWith("local", "0123456789ab", "s1", true);
});

test("the stop button is red, as Stop of an instance is", () => {
  const item = show(one({ live: { status: "idle", remoteControl: true, background: true } }), { canWrite: true });
  expect(button(item, STOP)!.classList).toContain("text-destructive");
});

test("a writer sees stop on a background session", async () => {
  stopSession.mockResolvedValue({});
  const item = show(one({ live: { status: "idle", remoteControl: true, background: true } }), { canWrite: true });
  expect(button(item, PLAY)).toBeNull();
  button(item, STOP)!.click();
  await settle();
  expect(stopSession).toHaveBeenCalledWith("local", "0123456789ab", "s1");
});

test("a button click does not open the session", async () => {
  startBackground.mockResolvedValue({});
  stopSession.mockResolvedValue({});
  const item = show(
    {
      sessions: [
        row("s1", "local"),
        row("s2", "local", { live: { status: "idle", remoteControl: true, background: true } }),
      ],
      hosts: [status("local", "ok")],
    },
    { canWrite: true },
  );
  const links = [...item.querySelectorAll("ul a")];
  expect(links).toHaveLength(2);
  const reached = vi.fn();
  for (const link of links) link.addEventListener("click", reached);

  for (const label of [PLAY, STOP]) {
    const target = button(item, label)!;
    expect(target.closest("a")).toBeNull();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    expect(event.composedPath().some((node) => node instanceof HTMLAnchorElement)).toBe(false);
  }

  await settle();
  expect(reached).not.toHaveBeenCalled();
  expect(startBackground).toHaveBeenCalledTimes(1);
  expect(stopSession).toHaveBeenCalledTimes(1);
});

test("a failed action shows an alert above the list", async () => {
  startBackground.mockRejectedValue(new ApiError(404, "not found", { error: "not found" }));
  const item = show(one(), { canWrite: true });
  button(item, PLAY)!.click();
  await settle();
  const alert = item.querySelector('[role="alert"]')!;
  expect(alert.textContent?.trim()).toBe(
    "title-s1: This node cannot start background sessions yet. Update the node first.",
  );
  expect(alert.compareDocumentPosition(item.querySelector("ul")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("a failed stop of a session without a name names it by its short id", async () => {
  stopSession.mockRejectedValue(new ApiError(500, "The session did not stop.", { error: "The session did not stop." }));
  const id = "14fc543e-92c1-4df4-bd9d-676d81368707";
  const item = show(one({ id, name: undefined, live: { status: "idle", remoteControl: true, background: true } }), {
    canWrite: true,
  });
  button(item, STOP)!.click();
  await settle();
  expect(item.querySelector('[role="alert"]')!.textContent?.trim()).toBe("14fc543e: The session did not stop.");
});

/** The names of the buttons in the action strips. The relative time is a button too, but it is not in a strip. */
const stripButtons = (item: HTMLElement) =>
  [...item.querySelectorAll('[data-slot="entity-card-actions"] button')].map((entry) =>
    entry.getAttribute("aria-label"),
  );

test("a reader sees no button that changes a session", () => {
  const item = show(one({ live: { status: "idle", remoteControl: true, background: true } }));
  expect(stripButtons(item)).toEqual(["Memory"]);
  document.body.innerHTML = "";
  expect(stripButtons(show(one()))).toEqual([]);
});

test("the row still opens the session view", () => {
  const item = show(one(), { canWrite: true });
  const link = item.querySelector("ul a") as HTMLAnchorElement;
  expect(link.getAttribute("href")).toBe("/sessions?host=local&instance=0123456789ab&session=s1");
  expect(link.textContent).toContain("title-s1");
});

test("the buttons sit in the card action strip, and the link covers the card above it", () => {
  const item = show(one(), { canWrite: true });
  const card = item.querySelector('[data-slot="entity-card"]')!;
  const strip = card.querySelector('[data-slot="entity-card-actions"]')!;
  expect(strip.querySelector(`button[aria-label="${PLAY}"]`)).not.toBeNull();
  expect(strip.className).toContain("z-10");
  expect(card.className).toContain("relative");
  expect(strip.closest("a")).toBeNull();
  expect(card.querySelector("a")!.getAttribute("href")).toBe("/sessions?host=local&instance=0123456789ab&session=s1");
});

test("a row with no button has no strip", () => {
  expect(show(one(), { canWrite: true }).querySelector('[data-slot="entity-card-actions"]')).not.toBeNull();
  // A reader of a stopped session without a claude.ai address has nothing to press.
  document.body.innerHTML = "";
  expect(show(one()).querySelector('[data-slot="entity-card-actions"]')).toBeNull();
});

test("the Remote Control icon lets a tap through to the row link and keeps its label", () => {
  const item = show(one({ live: { status: "idle", remoteControl: true, background: true } }));
  const icon = item.querySelector('[role="img"][aria-label^="Remote Control."]')!;
  expect(icon.closest(".pointer-events-none")).not.toBeNull();
  expect(icon.getAttribute("aria-label")).toBe("Remote Control. Running, idle");
});

test("a disabled button keeps pointer events, so a click on it never reaches the row link", async () => {
  let release!: () => void;
  startBackground.mockReturnValue(new Promise<void>((resolve) => (release = resolve)));
  const item = show(one(), { canWrite: true });
  const link = item.querySelector("ul a")!;
  const reached = vi.fn();
  link.addEventListener("click", reached);
  const play = button(item, PLAY)!;
  play.click();
  await settle();
  expect(play.disabled).toBe(true);
  expect(play.closest('[data-slot="entity-card-actions"]')!.className).toContain(
    "[&_button:disabled]:pointer-events-auto",
  );
  play.click();
  await settle();
  expect(reached).not.toHaveBeenCalled();
  expect(startBackground).toHaveBeenCalledTimes(1);
  release();
  await settle();
});

test("a server session shows the stop label that says it starts again", () => {
  const item = show(
    one({ id: "aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee", live: { status: "idle", remoteControl: true } }),
    {
      canWrite: true,
    },
  );
  expect(button(item, "Stop this session. It starts again when someone opens it.")).not.toBeNull();
});

const menuButton = (item: HTMLElement) =>
  item.querySelector('button[aria-label="More actions"]') as HTMLButtonElement | null;

const infoButton = (item: HTMLElement) =>
  item.querySelector('button[aria-label="Why no action"]') as HTMLButtonElement | null;

test("the origin icon has its label", () => {
  const item = show(one({ origin: "background" }));
  const icon = item.querySelector('[role="img"][aria-label="Background session"]')!;
  expect(icon).not.toBeNull();
  expect(icon.getAttribute("title")).toBe("Background session");
  expect(item.querySelector('[role="img"][aria-label$="session"], [role="img"][aria-label="Script"]')).not.toBeNull();
  expect(item.querySelector("[data-session-title]")!.parentElement!.contains(icon)).toBe(true);
  expect(show(one()).querySelector('[aria-label="Server session"]')).toBeNull();
});

test("a stopped server session shows the Remote Control icon with a gray dot", () => {
  const item = show(one({ origin: "server", remoteControl: true }));
  const icon = item.querySelector('[role="img"][aria-label^="Remote Control."]')!;
  expect(icon.getAttribute("aria-label")).toBe("Remote Control. Not running");
  expect(icon.querySelector("span")!.className).toContain("bg-muted-foreground/50");
});

const OPEN_LABEL = "Open in Claude (opens in a new tab)";
const inStrip = (item: HTMLElement, label: string) =>
  item.querySelector<HTMLButtonElement>(`[data-slot="entity-card-actions"] button[aria-label="${label}"]`);

test("Open in Claude is a button with an icon in the action strip, for a reader too", () => {
  const spy = vi.spyOn(window, "open").mockReturnValue(null);
  const item = show(one({ claudeUrl: "https://claude.ai/code/session_abcdefghij" }));
  const entry = inStrip(item, OPEN_LABEL)!;
  expect(entry.textContent?.trim()).toBe("Open in Claude");
  expect(entry.querySelector("svg")).not.toBeNull();
  expect(menuButton(item)).toBeNull();
  entry.click();
  expect(spy).toHaveBeenCalledWith("https://claude.ai/code/session_abcdefghij", "_blank", "noopener,noreferrer");
  spy.mockRestore();
});

test("no Open in Claude button without a claude.ai session address", () => {
  for (const claudeUrl of [undefined, "javascript:alert(1)", "https://evil.example/code/session_abcdefghij"]) {
    expect(inStrip(show(one({ claudeUrl })), OPEN_LABEL)).toBeNull();
    document.body.innerHTML = "";
  }
});

test("a running session has a Memory button that opens its process tree, a stopped one has none", () => {
  expect(inStrip(show(one()), "Memory")).toBeNull();
  document.body.innerHTML = "";
  const item = show(one({ live: { status: "idle", remoteControl: false } }));
  const memory = inStrip(item, "Memory")!;
  expect(memory.querySelector("svg")).not.toBeNull();
  expect(watchTree).not.toHaveBeenCalled();
  memory.click();
  flushSync();
  const shown = one().sessions[0]!;
  expect(watchTree).toHaveBeenCalledWith(
    { host: shown.host.id, instance: shown.instance.id, session: shown.id },
    expect.any(Function),
  );
});

test("memory sits before the relative time at the end of the id line, and a tap on the time gives the date", async () => {
  const item = show(one({ memory: 314572800 }));
  const end = item.querySelector("[data-session-end]")!;
  expect(end.className).toContain("ml-auto");
  const [memory, time] = [...end.children];
  expect(memory!.matches("[data-session-memory]")).toBe(true);
  expect(memory!.querySelector("svg[aria-hidden='true']")).not.toBeNull();
  const trigger = time!.matches("[data-session-time]") ? (time as HTMLElement) : time!.querySelector("button")!;
  expect(trigger.textContent).toMatch(/ago|now/);
  // The time that the harness gives the list.
  const date = shortDate("2026-11-19T10:00:00.000Z", Date.parse("2026-11-19T12:00:00Z"));
  expect(trigger.textContent).not.toContain(date);
  trigger.click();
  await settle();
  expect(document.body.textContent).toContain(date);
});

const reasonOf = async (item: HTMLElement) => {
  const info = infoButton(item)!;
  info.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
  );
  info.click();
  await settle();
  return document.body.textContent;
};

test("the info button gives the reason", async () => {
  const item = show(one({ origin: "terminal", remoteControl: true, live: { status: "idle", remoteControl: true } }), {
    canWrite: true,
  });
  expect(infoButton(item)).not.toBeNull();
  expect(await reasonOf(item)).toContain("It runs in a terminal. Stop it there.");
});

test("a reader sees no info button", () => {
  expect(
    infoButton(show(one({ origin: "terminal", remoteControl: true, live: { status: "idle", remoteControl: true } }))),
  ).toBeNull();
});

test("a new node's row without an origin gets the generic reason", async () => {
  const item = show(one({ remoteControl: true, live: { status: "idle", remoteControl: true } }), { canWrite: true });
  expect(infoButton(item)).not.toBeNull();
  expect(await reasonOf(item)).toContain("This session has no action here.");
});

test("an older node's row (no remoteControl) gets no info button", () => {
  expect(infoButton(show(one({ live: { status: "idle", remoteControl: true } }), { canWrite: true }))).toBeNull();
});

const filterInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Filter sessions"]')!;

const slash = (target: EventTarget) => {
  const event = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const oneSession = (): AllSessions => ({ sessions: [row("a1", "local")], hosts: [status("local", "ok")] });

test("/ puts the cursor in the filter", () => {
  show(oneSession());
  const event = slash(window);
  expect(document.activeElement).toBe(filterInput());
  expect(event.defaultPrevented).toBe(true);
});

test("/ typed into the filter does not move the focus", () => {
  show(oneSession());
  filterInput().focus();
  const event = slash(filterInput());
  expect(document.activeElement).toBe(filterInput());
  expect(event.defaultPrevented).toBe(false);
});

test("the filter names its shortcut", () => {
  show(oneSession());
  expect(filterInput().getAttribute("aria-keyshortcuts")).toBe("/");
});

test("the / listener goes away when the list unmounts", () => {
  show(oneSession());
  for (const stop of open.splice(0)) stop();
  expect(slash(window).defaultPrevented).toBe(false);
});

// The filter and sort buttons of the bar. bits-ui opens a menu on pointer down and selects an item on pointer up.
const mouse = (el: Element, ...types: string[]) => {
  for (const type of types)
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", button: 0 }));
};

async function choose(item: HTMLElement, button: string, label: string) {
  mouse(item.querySelector(`button[aria-label="${button}"]`)!, "pointerdown");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
  const el = [...document.querySelectorAll('[role^="menuitem"]')].find(
    (entry) => entry.textContent?.trim() === label,
  ) as HTMLElement;
  mouse(el, "pointermove", "pointerdown", "pointerup");
  el.click();
  flushSync();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
}

const FILTER = "Filter sessions by state and type";
const SORT = "Sort sessions";
const live = { status: "busy", remoteControl: false };
const mixedRows = (): AllSessions => ({
  sessions: [
    row("a", "local", { origin: "server" }, "010000000000"),
    row("b", "local", { origin: "terminal", live, memory: 500 }, "010000000000"),
    row("c", "nas", { origin: "server", memory: 900, live: { status: "idle", remoteControl: false } }, "dddddddddddd"),
  ],
  hosts: [status("local", "ok"), status("nas", "ok")],
});

test("the filter menu narrows the list by status, and the count says so", async () => {
  const item = show(mixedRows());
  await choose(item, FILTER, "Offline");
  expect(titles(item)).toEqual(["title-a"]);
  expect(countLine(item)).toBe("1 of 3 sessions");
});

test("the filter menu narrows the list by type", async () => {
  const item = show(mixedRows());
  await choose(item, FILTER, "Server");
  expect(titles(item).sort()).toEqual(["title-a", "title-c"]);
});

test("filters that match nothing say so without a text", async () => {
  const item = show(mixedRows());
  await choose(item, FILTER, "Script");
  expect(item.textContent).toContain("No session matches the filters.");
  expect(item.textContent).not.toContain('No session matches ""');
});

test("a text filter on top of the menu filters keeps the message with the text", async () => {
  const item = show(mixedRows());
  await choose(item, FILTER, "Script");
  const input = item.querySelector<HTMLInputElement>('input[aria-label="Filter sessions"]')!;
  input.value = "zzz";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(item.textContent).toContain('No session matches "zzz" with the filters.');
});

test("the empty state has a Clear filters button that brings the rows back", async () => {
  const item = show(mixedRows());
  await choose(item, FILTER, "Script");
  const clear = [...item.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Clear filters")!;
  clear.click();
  flushSync();
  expect(titles(item).length).toBe(3);
  expect(JSON.parse(sessionStorage.getItem("claude-rc-list-options")!)).toMatchObject({ status: [], type: [] });
});

test("an empty list from the text filter alone has no Clear filters button", () => {
  const item = show(mixedRows());
  const input = item.querySelector<HTMLInputElement>('input[aria-label="Filter sessions"]')!;
  input.value = "zzz";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(item.textContent).toContain('No session matches "zzz".');
  expect([...item.querySelectorAll("button")].some((entry) => entry.textContent?.trim() === "Clear filters")).toBe(
    false,
  );
});

const searchRow = (item: HTMLElement) =>
  item.querySelector('input[aria-label="Filter sessions"]')!.closest("[data-search-row]")!;

test("the filter and sort buttons share a row with the text filter, not with the Nodes and Instances buttons", () => {
  const item = show(threeInstances());
  const bar = searchRow(item);
  expect(bar.querySelector('button[aria-label="Filter sessions by state and type"]')).not.toBeNull();
  expect(bar.querySelector('button[aria-label="Sort sessions"]')).not.toBeNull();
  expect(bar.querySelector('button[aria-label="Filter by node"]')).toBeNull();
  expect(bar.querySelector('button[aria-label="Filter by instance"]')).toBeNull();
  expect(item.querySelector('button[aria-label="Filter by node"]')).not.toBeNull();
});

test("the Nodes and Instances buttons share the width of their row", () => {
  const item = show(threeInstances());
  const group = searchRow(item).previousElementSibling!;
  expect(group.children).toHaveLength(2);

  for (const cell of group.children) {
    expect(cell.className).toContain("flex-1");
    expect(cell.className).toContain("[&_button]:w-full");
  }
});

test("with one node and one instance the text filter and the two buttons are the only row", () => {
  const item = show(
    { sessions: [row("a", "local"), row("b", "local")], hosts: [status("local", "ok")] },
    { hosts: [hosts[0]!] },
  );
  const bar = searchRow(item);
  expect(bar.querySelector('button[aria-label="Sort sessions"]')).not.toBeNull();
  expect(bar.previousElementSibling).toBeNull();
});

test("the memory sort orders the cards of a group by memory", async () => {
  const data: AllSessions = {
    sessions: [
      row("a", "local", { memory: 10, live: { status: "idle", remoteControl: false } }),
      row("b", "local", { memory: 900, live: { status: "idle", remoteControl: false } }),
      row("c", "local", { lastActiveAt: "2026-12-01T00:00:00.000Z" }),
    ],
    hosts: [status("local", "ok")],
  };
  const item = show(data);
  await choose(item, SORT, "Memory, highest first");
  expect(titles(item)).toEqual(["title-b", "title-a", "title-c"]);
  expect(JSON.parse(sessionStorage.getItem("claude-rc-list-options")!).sort).toBe("memory");
});

test("with grouping off the list is one flat grid in time order, and the cards name node and instance", async () => {
  const data: AllSessions = {
    sessions: [
      row("old", "local", { lastActiveAt: "2026-01-01T00:00:00.000Z" }, "010000000000"),
      row("new", "nas", { lastActiveAt: "2026-03-01T00:00:00.000Z" }, "dddddddddddd"),
      row("busy", "local", { live, lastActiveAt: "2025-01-01T00:00:00.000Z" }, "020000000000"),
    ],
    hosts: [status("local", "ok"), status("nas", "ok")],
  };
  const item = show(data);
  expect(item.querySelector("[data-session-where]")).toBeNull();
  await choose(item, SORT, "Group by node and instance");
  expect(groupButtons(item)).toEqual([]);
  expect(titles(item)).toEqual(["title-new", "title-old", "title-busy"]);
  expect([...item.querySelectorAll("[data-session-where]")].map((el) => el.textContent?.trim())).toEqual([
    "Basement NAS · inst-dd",
    "hub · inst-01",
    "hub · inst-02",
  ]);
});

test("the saved options apply at mount, and a broken value gives the default view", () => {
  sessionStorage.setItem("claude-rc-list-options", JSON.stringify({ status: ["offline"], grouped: false }));
  expect(titles(show(mixedRows()))).toEqual(["title-a"]);
  document.body.innerHTML = "";
  sessionStorage.setItem("claude-rc-list-options", "not json");
  expect(titles(show(mixedRows()))).toEqual(["title-b", "title-a", "title-c"]);
});

test("the Nodes and Instances buttons have a value only when a choice is made", () => {
  const item = show(threeInstances());
  expect(item.querySelector('button[aria-label="Filter by node"]')!.textContent!.trim()).toBe("Nodes");
  expect(item.querySelector('button[aria-label="Filter by instance"]')!.textContent!.trim()).toBe("Instances");
});
