// @vitest-environment jsdom
import { QueryClient } from "@tanstack/svelte-query";
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../../shared/http";
import type { AllSessions, GlobalSession } from "./api";
import SessionViewHarness from "./SessionViewHarness.svelte";

vi.mock("$app/navigation", () => ({ goto: vi.fn(async () => {}), replaceState: vi.fn() }));
const release = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn(() => release));
vi.mock("../../realtime/sessions", () => ({ connectSessions: connect }));
const stopTree = vi.hoisted(() => vi.fn());
const connectTree = vi.hoisted(() => vi.fn(() => stopTree));
vi.mock("../../realtime/processtree", () => ({ connectProcessTree: connectTree }));
const startBackground = vi.hoisted(() => vi.fn());
const stopSession = vi.hoisted(() => vi.fn());
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  startBackground,
  stopSession,
  getTouched: async () => [
    { path: "/proj/src/a.ts", inside: true, tool: "write", at: "2026-11-12T10:00:00Z", confirmed: true },
  ],
}));

const open: Array<() => void> = [];
afterEach(() => {
  for (const url of open.splice(0)) url();
  document.body.innerHTML = "";
  connect.mockClear();
  release.mockClear();
  connectTree.mockClear();
  stopTree.mockClear();
  startBackground.mockReset();
  stopSession.mockReset();
});

// The harness shows host "h", instance "i", session "s1".
const row = (id: string, host: string, inst: string, name: string): GlobalSession => ({
  id,
  root: "/proj",
  name,
  startedAt: "2026-11-12T10:00:00Z",
  lastActiveAt: "2026-11-12T10:00:00Z",
  instance: { id: inst, name: inst, path: "/p", state: "active" },
  host: { id: host, name: host },
});

function show(
  data: AllSessions | undefined,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  canWrite = false,
  session = "s1",
) {
  if (data) client.setQueryData(["all-sessions"], data);
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(SessionViewHarness, { target, props: { view: "touched", client, canWrite, session } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

test("SessionView finds the session in the all-sessions cache by host, instance and id", () => {
  const item = show({
    sessions: [
      row("s1", "other", "i", "wrong host"),
      row("s1", "h", "j", "wrong instance"),
      row("s2", "h", "i", "wrong id"),
      row("s1", "h", "i", "the one"),
    ],
    hosts: [{ id: "h", name: "box", status: "ok" }],
  });
  expect(item.querySelector("h2")!.textContent).toBe("the one");
});

test("SessionView shows the memory of the session in the header, and none without it", () => {
  const hosts: AllSessions["hosts"] = [{ id: "h", name: "box", status: "ok" }];
  const withMemory = show({ sessions: [{ ...row("s1", "h", "i", "the one"), memory: 314572800 }], hosts });
  expect(withMemory.querySelector("header [data-session-memory]")?.textContent?.trim()).toBe("300 MB");
  document.body.innerHTML = "";
  const without = show({ sessions: [row("s1", "h", "i", "the one")], hosts });
  expect(without.querySelector("header")).not.toBeNull();
  expect(without.querySelector("[data-session-memory]")).toBeNull();
});

test("SessionView opens the stream at mount and releases it at unmount", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  show({ sessions: [], hosts: [] }, client);
  expect(connect).toHaveBeenCalledWith(client);
  for (const url of open.splice(0)) url();
  expect(release).toHaveBeenCalledTimes(1);
});

test("SessionView shows the host status when the session is missing and the host is not ok", () => {
  const loading = show({ sessions: [], hosts: [{ id: "h", name: "box", status: "loading" }] });
  expect(loading.textContent).toContain("box: loading");
  expect(loading.textContent).not.toContain("Session not found.");
  const offline = show({
    sessions: [],
    hosts: [
      { id: "h", name: "box", status: "offline", error: "unreachable" },
      { id: "x", name: "other", status: "error", error: "boom" },
    ],
  });
  expect(offline.textContent).toContain("box: not answering");
  expect(offline.textContent).not.toContain("boom");
});

test("SessionView says the session is not found when its host is ok", () => {
  const item = show({
    sessions: [row("s1", "other", "i", "elsewhere")],
    hosts: [{ id: "h", name: "box", status: "ok" }],
  });
  expect(item.textContent).toContain("Session not found.");
  expect(item.textContent!.toLowerCase()).not.toContain("update");
});

test("SessionView keeps the session when a refresh fails", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const item = show(
    { sessions: [row("s1", "h", "i", "the one")], hosts: [{ id: "h", name: "box", status: "ok" }] },
    client,
  );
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
    expect(item.querySelector("h2")!.textContent).toBe("the one");
    expect(item.textContent).not.toContain("Could not load the session");
  } finally {
    globalThis.fetch = real;
  }
});

const START = "Start in background with Remote Control";
const RESTART = "Restart with Remote Control";
const hosts = [{ id: "h", name: "box", status: "ok" as const }];
const withSession = (extra: Partial<GlobalSession>) => ({
  sessions: [{ ...row("s1", "h", "i", "the one"), ...extra }],
  hosts,
});
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const byText = (text: string) =>
  [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);

const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  flushSync();
};

test("an inactive session starts without a dialog", async () => {
  startBackground.mockResolvedValue({ short: "s1" });
  show(withSession({}), client(), true);
  byText(START)!.click();
  await settle();
  expect(startBackground).toHaveBeenCalledWith("h", "i", "s1", false);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  const status = document.querySelector('[role="status"]')!;
  expect(status.textContent).toContain(
    "The session runs in the background with Remote Control. Open it on claude.ai or in the Claude app.",
  );
});

test("a live session asks first", async () => {
  startBackground.mockResolvedValue({ short: "s1" });
  show(withSession({ live: { status: "idle", remoteControl: false } }), client(), true);
  byText(RESTART)!.click();
  await settle();
  expect(startBackground).not.toHaveBeenCalled();
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain("Restart this session in the background?");
  expect(dialog.textContent).toContain("The conversation itself is kept.");
  expect(dialog.textContent).not.toContain("The session is busy now.");
  byText("Cancel")!.click();
  await settle();
  expect(startBackground).not.toHaveBeenCalled();
  byText(RESTART)!.click();
  await settle();
  byText("Stop and restart")!.click();
  await settle();
  expect(startBackground).toHaveBeenCalledTimes(1);
  expect(startBackground).toHaveBeenCalledWith("h", "i", "s1", true);
});

test("a busy session says so", async () => {
  show(withSession({ live: { status: "busy", remoteControl: false } }), client(), true);
  byText(RESTART)!.click();
  await settle();
  expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain(
    "The conversation itself is kept. The session is busy now.",
  );
});

test.each([
  ["the catch-all of an older node", new ApiError(404, "not found", { error: "not found" })],
  ["an empty body", new ApiError(404, "Not Found")],
])("a 404 shows the update text: %s", async (_name, failure) => {
  startBackground.mockRejectedValue(failure);
  show(withSession({}), client(), true);
  byText(START)!.click();
  await settle();
  expect(document.querySelector('[role="alert"]')!.textContent).toContain(
    "This node cannot start background sessions yet. Update the node first.",
  );
});

test("a missing session shows its own text", async () => {
  startBackground.mockRejectedValue(new ApiError(404, "session not found", { error: "session not found" }));
  show(withSession({}), client(), true);
  byText(START)!.click();
  await settle();
  const alert = document.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain("session not found");
  expect(alert.textContent).not.toContain("Update the node");
});

test("no button for a reader", () => {
  show(withSession({}));
  expect(byText(START)).toBeUndefined();
});

test("no button for a remote controlled session", () => {
  show(withSession({ live: { status: "idle", remoteControl: true } }), client(), true);
  expect(byText(START)).toBeUndefined();
});

const STOP = "Stop this session";
const STOP_SERVER = "Stop this session. It starts again when someone opens it.";
const stopButton = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

test("the stop button is red, as Stop of an instance is", () => {
  show(withSession({ live: { status: "idle", remoteControl: true, background: true } }), client(), true);
  expect(stopButton(STOP)!.classList).toContain("text-destructive");
});

test("a background session can be stopped", async () => {
  stopSession.mockResolvedValue({ stopped: true });
  show(withSession({ live: { status: "idle", remoteControl: true, background: true } }), client(), true);
  stopButton(STOP)!.click();
  await settle();
  expect(stopSession).toHaveBeenCalledWith("h", "i", "s1");
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.querySelector('[role="status"]')!.textContent).toContain("The session is stopped.");
});

test("a server session shows the starts-again label and success text", async () => {
  stopSession.mockResolvedValue({ stopped: true });
  const id = "2c82c1e2-c87f-5ad0-8721-058760173de5";
  show(withSession({ id, live: { status: "idle", remoteControl: true } }), client(), true, id);
  expect(stopButton(STOP)).toBeNull();
  expect(stopButton(STOP_SERVER)!.title).toBe(STOP_SERVER);
  stopButton(STOP_SERVER)!.click();
  await settle();
  expect(stopSession).toHaveBeenCalledWith("h", "i", id);
  expect(document.querySelector('[role="status"]')!.textContent).toContain(
    "The session is stopped. It starts again when someone opens it.",
  );
});

test("no stop button on a terminal session", () => {
  show(withSession({ live: { status: "idle", remoteControl: false } }), client(), true);
  expect(document.querySelector('button[aria-label^="Stop this session"]')).toBeNull();
});

test("no stop button for a reader", () => {
  show(withSession({ live: { status: "idle", remoteControl: true, background: true } }), client(), false);
  expect(document.querySelector('button[aria-label^="Stop this session"]')).toBeNull();
});

test("a stop on an older node shows the update text", async () => {
  stopSession.mockRejectedValue(new ApiError(404, "not found", { error: "not found" }));
  show(withSession({ live: { status: "idle", remoteControl: true, background: true } }), client(), true);
  stopButton(STOP)!.click();
  await settle();
  expect(document.querySelector('[role="alert"]')!.textContent).toContain(
    "This node cannot stop sessions yet. Update the node first.",
  );
});

test("the view names the origin once: the icon next to the word is decorative", () => {
  const item = show(withSession({ origin: "server" }), client(), true);
  const header = item.querySelector("header")!;
  expect(header.querySelector('[aria-label="Server session"]')).toBeNull();
  expect(header.querySelector('[role="img"]')).toBeNull();
  const icon = header.querySelector("svg")!;
  expect(icon.closest('[aria-hidden="true"]')).not.toBeNull();
  expect(header.textContent!.split("Server session").length - 1).toBe(1);
});

test("the view links to claude.ai", () => {
  const url = "https://claude.ai/code/session_abcdefghij";
  const item = show(withSession({ origin: "server", claudeUrl: url }), client(), true);
  const link = [...item.querySelectorAll("a")].find((entry) => entry.textContent?.trim() === "Open in Claude")!;
  expect(link.getAttribute("href")).toBe(url);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link.getAttribute("aria-label")).toBe("Open in Claude (opens in a new tab)");
});

test("the view has no claude.ai link for an address that is not a claude.ai session", () => {
  const openLink = () =>
    [...document.querySelectorAll("a")].find((entry) => entry.textContent?.trim() === "Open in Claude");
  show(withSession({ origin: "server", claudeUrl: "javascript:alert(1)" }), client(), true);
  expect(openLink()).toBeUndefined();
  expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
  document.body.innerHTML = "";
  show(withSession({ origin: "server", claudeUrl: "https://evil.example/code/session_abcdefghij" }), client(), true);
  expect(openLink()).toBeUndefined();
});

test("the view says why there is no action", () => {
  const item = show(withSession({ origin: "server", remoteControl: true }), client(), true);
  expect(item.textContent).toContain("Its server starts it when you open it in the Claude app.");
  expect(byText(START)).toBeUndefined();
});

test("a reader and an older node see no reason", () => {
  expect(show(withSession({ origin: "server", remoteControl: true }), client(), false).textContent).not.toContain(
    "Its server starts it",
  );
  document.body.innerHTML = "";
  // An older node sends no remoteControl: the view cannot say why.
  const older = show(withSession({ live: { status: "idle", remoteControl: true } }), client(), true);
  expect(older.querySelector("[data-session-reason]")).toBeNull();
});

test("a new node's session without an origin gets the generic reason", () => {
  const item = show(
    withSession({ remoteControl: true, live: { status: "idle", remoteControl: true } }),
    client(),
    true,
  );
  expect(item.querySelector("[data-session-reason]")!.textContent).toBe("This session has no action here.");
});

const FILES = '[aria-label="Session files"]';
const links = (item: HTMLElement) => [...item.querySelectorAll("a")].map((link) => link.textContent!.trim());

function showWith(props: { back?: boolean; split?: boolean; file?: string }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["all-sessions"], {
    sessions: [row("s1", "h", "i", "one")],
    hosts: [{ id: "h", name: "h", status: "ok" }],
  });
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(SessionViewHarness, { target, props: { view: "touched", client, ...props } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

test("back=false hides Back to sessions", () => {
  expect(links(showWith({ back: true }))).toContain("Back to sessions");
  document.body.innerHTML = "";
  expect(links(showWith({ back: false }))).not.toContain("Back to sessions");
});

test("the selected tab has the card color, so it stands out on the off-white light page", () => {
  const item = showWith({ back: true });
  const selected = item.querySelector<HTMLElement>('[data-slot="tabs-trigger"][aria-selected="true"]')!;
  expect(selected.className).toContain("data-active:bg-card");
  expect(selected.className).not.toContain("data-active:bg-background");
});

test("back=false shows a Close button that leads to the session list", () => {
  const close = showWith({ back: false }).querySelector<HTMLAnchorElement>('a[aria-label="Close session"]');
  expect(close).not.toBeNull();
  expect(close!.getAttribute("href")).toBe("/sessions");
  expect(close!.getAttribute("title")).toBe("Close session");
  document.body.innerHTML = "";
  expect(showWith({ back: true }).querySelector('a[aria-label="Close session"]')).toBeNull();
});

test("split with an open file shows the file tabs next to the preview", () => {
  const item = showWith({ split: true, file: "src/a.ts" });
  expect(item.querySelector(FILES)).not.toBeNull();
  expect(links(item)).toContain("Back to touched files");
});

test("without split an open file hides the file tabs", () => {
  const item = showWith({ file: "src/a.ts" });
  expect(item.querySelector(FILES)).toBeNull();
  expect(links(item)).toContain("Back to touched files");
});

test("SessionView offers Memory only for a running session, also to a reader, and opens the stream with the dialog", () => {
  const hosts: AllSessions["hosts"] = [{ id: "h", name: "box", status: "ok" }];
  const button = () => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Memory");
  show({ sessions: [row("s1", "h", "i", "stopped")], hosts });
  expect(button()).toBeUndefined();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
  show({ sessions: [{ ...row("s1", "h", "i", "running"), live: { remoteControl: true } }], hosts });
  expect(connectTree).not.toHaveBeenCalled();
  button()!.click();
  flushSync();
  expect(connectTree).toHaveBeenCalledWith({ host: "h", instance: "i", session: "s1" }, expect.any(Function));
  expect(stopTree).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>('[data-slot="dialog-close"], [data-dialog-close]')!.click();
  flushSync();
  expect(stopTree).toHaveBeenCalledTimes(1);
});
