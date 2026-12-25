// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { QueryClient } from "@tanstack/svelte-query";
import { createQueryClient } from "#lib/shared/query";
import InstanceListHarness from "./InstanceListHarness.svelte";

const inst = (record: Record<string, unknown> = {}) => ({
  id: "a",
  path: "/work/a",
  name: "alpha",
  state: "active",
  startedAt: new Date(Date.now() - 3 * 3600_000 - 60_000).toISOString(),
  user: "bob",
  ...record,
});

const open: Array<() => void> = [];
let list: ReturnType<typeof inst>[];
let stops: string[];
let pauses: string[];
let restarts: string[];
// The 428 body of a restart that does not add trust. Null is a trusted folder.
let untrusted: unknown;
let stopHangs: boolean;
// How often the list and the logs were read.
let listReads: number;
let logReads: number;
// The settings help answer. Null is an old node: the hub answers 404.
let help: unknown;
let patches: { url: string; body: unknown }[];
let patchAnswer: () => Response | Promise<Response>;

/** The answer of the fake hub to a write: a PATCH, a DELETE, or a POST to restart or pause. Undefined for any other call. */
function answerWrite(text: string, init: RequestInit): Response | Promise<Response> | undefined {
  if (init.method === "PATCH") {
    patches.push({ url: text, body: JSON.parse(String(init.body)) });
    return patchAnswer();
  }

  if (init.method === "DELETE") {
    stops.push(decodeURIComponent(text.split("/").pop()!));
    if (stopHangs) return new Promise(() => {});
    return new Response(null, { status: 204 });
  }

  if (init.method === "POST" && text.endsWith("/restart")) {
    restarts.push(text);
    if (untrusted && !init.body) return new Response(JSON.stringify(untrusted), { status: 428 });
    return new Response(null, { status: 204 });
  }

  if (init.method === "POST" && text.endsWith("/pause")) {
    pauses.push(text);
    return new Response(null, { status: 204 });
  }

  return undefined;
}

const fakeHub = async (url: string, init: RequestInit = {}) => {
  const text = String(url);
  if (text.endsWith("/instance-settings") && help) return new Response(JSON.stringify(help), { status: 200 });
  const written = answerWrite(text, init);
  if (written) return written;
  if (text.includes("/sessions") || text.includes("/permissions")) return new Response("[]", { status: 200 });
  if (text.includes("/logs")) return (logReads++, new Response(JSON.stringify({ log: "LOG LINE" }), { status: 200 }));
  if (/\/instances(\?|$)/.test(text)) return (listReads++, new Response(JSON.stringify(list), { status: 200 }));
  return new Response(JSON.stringify({ error: "no" }), { status: 404 });
};

beforeEach(() => {
  help = null;
  patches = [];
  patchAnswer = () => new Response(JSON.stringify({ instance: inst(), previous: {} }), { status: 200 });
  list = [inst()];
  stops = [];
  pauses = [];
  restarts = [];
  untrusted = null;
  stopHangs = false;
  listReads = 0;
  logReads = 0;
  vi.stubGlobal("fetch", fakeHub);
});
afterEach(() => {
  for (const helper of open.splice(0)) helper();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function until(callback: () => boolean) {
  for (let index = 0; index < 100 && !callback(); index++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    flushSync();
  }

  expect(callback()).toBe(true);
}

// The question dialog (a shadcn AlertDialog in the body). Answer it by the label of its button.
const dialogText = () => document.querySelector('[role="alertdialog"]')?.textContent ?? null;

const answer = async (label: string) => {
  const htmlButtonElement = [...document.querySelectorAll('[role="alertdialog"] button')].find(
    (element) => element.textContent?.trim() === label,
  ) as HTMLButtonElement;
  htmlButtonElement.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  flushSync();
};

async function show(props: { canWrite?: boolean; client?: QueryClient } = {}) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(InstanceListHarness, { target, props: { host: "h", client: createQueryClient(), ...props } });
  open.push(() => unmount(mounted));
  flushSync();
  await until(() => !!document.querySelector("h3"));
  return target;
}

const btn = (label: string) => document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

const openMenu = () => {
  btn("More actions for alpha")!.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
  );
  flushSync();
};

const items = () => [...document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];
const item = (label: string) => items().find((element) => element.textContent?.trim() === label);
const strip = () => document.querySelector('[data-slot="entity-card-actions"]')!;

test("the card shows the name, state, path, and user with uptime", async () => {
  const shown = await show();
  expect(shown.querySelector("h3")?.textContent).toBe("alpha");
  expect(shown.querySelector('[role="img"][aria-label="active"]')).not.toBeNull();
  expect(shown.textContent).toContain("/work/a");
  expect(shown.textContent).toContain("bob · up 3h 1m");
});

test("Pause and Resume stay in the strip", async () => {
  const shown = await show();
  expect(btn("Pause alpha")).not.toBeNull();
  expect(shown.querySelector('[data-slot="entity-card-actions"]')!.contains(btn("Pause alpha"))).toBe(true);
  btn("Pause alpha")!.click();
  await until(() => pauses.length === 1);
});

const RESTART_ASK =
  "The sessions of this folder stop. After the restart, open a session on claude.ai to bring it back. This works for about four hours.";

test("Logs and Restart are in the More menu, not in the strip", async () => {
  await show();
  expect(btn("Restart alpha")).toBeNull();
  expect([...strip().querySelectorAll("button, a")].some((element) => element.textContent?.includes("Logs"))).toBe(
    false,
  );
  openMenu();
  expect(items().map((htmlElement) => htmlElement.textContent?.trim())).toEqual(["Logs", "Restart", "Stop"]);
});

test("a paused instance gets no Restart", async () => {
  list = [inst({ state: "inactive" })];
  await show();
  expect(btn("Restart alpha")).toBeNull();
  openMenu();
  expect(items().map((htmlElement) => htmlElement.textContent?.trim())).toEqual(["Logs", "Stop"]);
});

test("a reader gets no Restart, and a More menu with Logs only", async () => {
  await show({ canWrite: false });
  expect(btn("Restart alpha")).toBeNull();
  openMenu();
  expect(items().map((htmlElement) => htmlElement.textContent?.trim())).toEqual(["Logs"]);
});

test("Restart asks first and sends one request only after yes", async () => {
  await show();
  openMenu();
  item("Restart")!.click();
  await until(() => dialogText() !== null);
  expect(dialogText()).toContain("Restart alpha?");
  expect(dialogText()).toContain(RESTART_ASK);
  await answer("Cancel");
  expect(restarts).toEqual([]);
  openMenu();
  item("Restart")!.click();
  await until(() => dialogText() !== null);
  await answer("Restart");
  await until(() => restarts.length === 1);
  expect(restarts[0]).toMatch(/\/instances\/a\/restart$/);
});

test("a restart in an untrusted folder asks for trust and then restarts with it", async () => {
  untrusted = { error: "folder is not trusted for bob", code: "untrusted", user: "bob", path: "/work/a" };
  await show();
  openMenu();
  item("Restart")!.click();
  await until(() => dialogText() !== null);
  await answer("Restart");
  await until(() => !!dialogText()?.includes("Trust the folder of alpha?"));
  expect(dialogText()).toContain("Claude Code does not trust /work/a for bob");
  expect(restarts.length).toBe(1);
  await answer("Trust and restart");
  await until(() => restarts.length === 2);
  expect(document.body.textContent).not.toContain("folder is not trusted for bob");
});

test("the Restart text adds a warning when the instance starts with no session", async () => {
  list = [inst({ settings: { createSession: false, spawnMode: "same-dir" } })];
  await show();
  openMenu();
  item("Restart")!.click();
  await until(() => dialogText() !== null);
  expect(dialogText()).toContain(
    `${RESTART_ASK} This instance starts with no session. Its sessions are archived at each stop and do not come back.`,
  );
});

test("a paused instance shows Resume", async () => {
  list = [inst({ state: "inactive" })];
  await show();
  expect(btn("Resume alpha")).not.toBeNull();
  expect(btn("Pause alpha")).toBeNull();
});

test("Stop is not in the strip but in the overflow menu", async () => {
  await show();
  expect(btn("Stop alpha")).toBeNull();
  openMenu();
  expect(items().map((htmlElement) => htmlElement.textContent?.trim())).toEqual(["Logs", "Restart", "Stop"]);
});

test("choosing Stop asks to confirm and calls stop only after yes", async () => {
  await show();
  openMenu();
  item("Stop")!.click();
  await until(() => dialogText() !== null);
  expect(dialogText()).toContain("Stop alpha?");
  expect(dialogText()).toContain("This removes it from the list. Use Pause to keep it.");
  await answer("Cancel");
  expect(stops).toEqual([]);
  openMenu();
  item("Stop")!.click();
  await until(() => dialogText() !== null);
  await answer("Stop");
  await until(() => stops.length === 1);
  expect(stops).toEqual(["a"]);
});

test("a pending instance has the overflow item disabled", async () => {
  stopHangs = true;
  await show();
  openMenu();
  item("Stop")!.click();
  await until(() => dialogText() !== null);
  await answer("Stop");
  await until(() => stops.length === 1);
  await until(() => !!btn("More actions for alpha"));
  openMenu();
  await until(() => items().length === 3);
  for (const element of items()) expect(element.hasAttribute("data-disabled")).toBe(true);
  item("Stop")!.click();
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(stops).toEqual(["a"]);
});

const logsItem = () => {
  openMenu();
  return item("Logs")!;
};

const logsDialog = () => document.querySelector('[role="dialog"]');

async function openLogs() {
  logsItem().click();
  flushSync();
  await until(() => !!logsDialog()?.querySelector("pre"));
}

// A list refresh, as the 5-second poll does it.
async function refreshList(client: QueryClient) {
  const before = listReads;
  await client.invalidateQueries({ queryKey: ["instances", "h"] });
  await until(() => listReads > before);
  await new Promise((resolve) => setTimeout(resolve, 30));
  flushSync();
}

test("Logs in the More menu opens a dialog with the logs of the instance", async () => {
  await show();
  await openLogs();
  expect(logsDialog()!.querySelector('[data-slot="dialog-title"]')!.textContent!.trim()).toBe("Logs of alpha");
  expect(logsDialog()!.querySelector("pre")!.textContent).toBe("LOG LINE");
  for (const card of document.querySelectorAll('[data-slot="entity-card"]'))
    expect(card.querySelector("pre")).toBeNull();
});

const closeLogs = () => logsDialog()!.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null;

test("the logs dialog closes with a chevron before the title, not a Close text button", async () => {
  await show();
  await openLogs();
  const close = closeLogs()!;
  expect(close.textContent!.trim()).toBe("");
  // The chevron-left path of the Tabler set. unplugin-icons gives the svg no class to look for.
  expect(close.querySelector("svg path")!.getAttribute("d")).toBe("m15 6l-6 6l6 6");
  const title = logsDialog()!.querySelector('[data-slot="dialog-title"]')!;
  expect(close.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect([...logsDialog()!.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Close")).toBe(
    false,
  );
});

test("the log text sits in a contained box that scrolls on its own", async () => {
  await show();
  await openLogs();
  const box = logsDialog()!.querySelector("pre")!;
  for (const name of ["border", "bg-card", "rounded-lg", "overflow-auto"]) expect(box.classList).toContain(name);
});

test("Close closes the logs dialog, and a second open reads the logs again", async () => {
  await show();
  await openLogs();
  expect(logReads).toBe(1);
  closeLogs()!.click();
  flushSync();
  await until(() => !logsDialog());
  await openLogs();
  expect(logReads).toBe(2);
});

test("a list refresh keeps the logs dialog open and does not read the logs again", async () => {
  const client = createQueryClient();
  await show({ client });
  await openLogs();
  await refreshList(client);
  expect(logsDialog()?.querySelector("pre")?.textContent).toBe("LOG LINE");
  expect(logReads).toBe(1);
});

test("the logs dialog stays open after its instance leaves the list", async () => {
  const errors = vi.spyOn(console, "error");
  const client = createQueryClient();
  await show({ client });
  await openLogs();
  list = [];
  await refreshList(client);
  await until(() => !document.querySelector('[data-slot="entity-card"]'));
  expect(logsDialog()?.querySelector("pre")?.textContent).toBe("LOG LINE");
  expect(errors).not.toHaveBeenCalled();
});

test("a starting row has no subtitle, no action strip, and no menu", async () => {
  list = [];
  stopHangs = true;
  const client = createQueryClient();
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(InstanceListHarness, { target, props: { host: "h", client } });
  open.push(() => unmount(mounted));
  flushSync();
  // A start that never answers keeps the "starting" row.
  client
    .getMutationCache()
    .build(client, { mutationKey: ["instances", "h", "start"], mutationFn: () => new Promise(() => {}) })
    .execute({ path: "/w/new" });
  await until(() => !!target.querySelector("h3"));
  expect(target.querySelector("h3")!.textContent).toBe("new");
  expect(target.textContent).not.toContain("starting...");
  const element = target.querySelector('[role="img"][aria-label="starting..."]')!;
  expect(element.className).toContain("bg-warning");
  expect(element.className).toContain("animate-pulse");
  expect(target.querySelector('[data-slot="entity-card-actions"]')).toBeNull();
  expect(target.querySelector("button")).toBeNull();
  const card = target.querySelector('[data-slot="entity-card"]')!;
  expect(card.querySelectorAll("div:empty").length).toBe(0);
  expect(card.querySelector(".text-xs.text-muted-foreground")).toBeNull();
});

const dot = (label: string) => document.querySelector(`[role="img"][aria-label="${label}"]`) as HTMLElement | null;

test("the status is a dot: green for active, grey for paused, red for failed, orange for another state", async () => {
  list = [inst()];
  await show();
  expect(dot("active")!.className).toContain("bg-success");
  expect(document.body.querySelector("[data-slot=badge]")).toBeNull();
  document.body.innerHTML = "";
  list = [inst({ state: "inactive" })];
  await show();
  expect(dot("paused")!.className).toContain("bg-muted-foreground");
  document.body.innerHTML = "";
  list = [inst({ state: "failed" })];
  await show();
  expect(dot("failed")!.className).toContain("bg-destructive");
  document.body.innerHTML = "";
  list = [inst({ state: "activating" })];
  await show();
  expect(dot("activating")!.className).toContain("bg-warning");
  expect(dot("activating")!.className).not.toContain("animate-pulse");
});

test("the heading truncates and has the full name as its title", async () => {
  list = [inst({ name: "a-very-long-instance-name" })];
  const shown = await show();
  const heading = shown.querySelector("h3")!;
  expect(heading.className).toContain("truncate");
  expect(heading.getAttribute("title")).toBe("a-very-long-instance-name");
});

test("a strip label is screen-reader text at narrow width, and the button keeps its name", async () => {
  const shown = await show();
  await until(() => [...shown.querySelectorAll("span")].some((span) => span.textContent === "Sessions"));
  const label = [...shown.querySelectorAll("span")].find((span) => span.textContent === "Sessions")!;
  expect(label.className).toContain("sr-only");
  expect(label.className).toContain("@min-[18rem]/strip:not-sr-only");
  expect(label.closest("a")!.getAttribute("title")).toBe("Sessions");
  expect(label.closest("a")!.textContent).toBe("Sessions");
});

const SETTINGS = { createSession: true, spawnMode: "same-dir" };
const HELP = {
  settings: [
    {
      key: "createSession",
      label: "Create a session at start",
      values: [
        { value: true, label: "On", explanation: "Node text for on." },
        { value: false, label: "Off", explanation: "Node text for off." },
      ],
      limits: "Node limits text.",
    },
    {
      key: "spawnMode",
      label: "Session folders",
      values: [
        { value: "same-dir", label: "Same folder", explanation: "Node text for same." },
        { value: "worktree", label: "Worktree", explanation: "Node text for worktree." },
      ],
    },
  ],
};
const RESTART_TEXT =
  "If this folder runs, applying this restarts its server. If Create a session at start is on, its sessions come back. If this folder is paused, the change is only saved.";
const menuLabels = () => items().map((htmlElement) => htmlElement.textContent?.trim());
const radio = (label: string) =>
  [...document.querySelectorAll("label")]
    .find(
      (htmlLabelElement) => htmlLabelElement.querySelector("[data-slot=field-title]")?.textContent?.trim() === label,
    )
    ?.querySelector("[role=radio]") as HTMLButtonElement | null;
const checked = (label: string) => radio(label)?.getAttribute("aria-checked") === "true";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (htmlButtonElement) => htmlButtonElement.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;

async function openSettings() {
  await show();
  await until(() => {
    openMenu();
    return menuLabels().includes("Settings");
  });
  items()
    .find((htmlElement) => htmlElement.textContent?.trim() === "Settings")!
    .click();
  flushSync();
  await until(() => !!button("Apply"));
}

const pick = (label: string) => {
  radio(label)!.click();
  flushSync();
};

test("an old node (help 404) shows no Settings action and no error banner", async () => {
  list = [inst({ settings: SETTINGS })];
  const shown = await show();
  await new Promise((resolve) => setTimeout(resolve, 50));
  flushSync();
  openMenu();
  expect(menuLabels()).toEqual(["Logs", "Restart", "Stop"]);
  expect(shown.querySelector(".error")).toBeNull();
  expect(document.body.textContent).not.toContain("Settings");
});

test("an instance without settings (an old node) has no Settings action", async () => {
  help = HELP;
  await show();
  await new Promise((resolve) => setTimeout(resolve, 50));
  flushSync();
  openMenu();
  expect(menuLabels()).toEqual(["Logs", "Restart", "Stop"]);
});

test("a user who cannot write gets no Settings action", async () => {
  help = HELP;
  list = [inst({ settings: SETTINGS })];
  await show({ canWrite: false });
  await new Promise((resolve) => setTimeout(resolve, 50));
  flushSync();
  openMenu();
  expect(menuLabels()).toEqual(["Logs"]);
  expect(document.body.textContent).not.toContain("Settings");
});

test("Settings opens a dialog with the node text, prefilled, and sends nothing until Apply", async () => {
  help = HELP;
  list = [inst({ settings: { createSession: false, spawnMode: "worktree" } })];
  await openSettings();
  const text = document.body.textContent!.replace(/\s+/g, " ");
  expect(text).toContain(RESTART_TEXT);
  for (const item of [
    "Create a session at start",
    "Session folders",
    "Node text for on.",
    "Node text for off.",
    "Node text for same.",
    "Node text for worktree.",
    "Node limits text.",
  ])
    expect(text).toContain(item);
  expect(checked("Off")).toBe(true);
  expect(checked("Worktree")).toBe(true);
  expect(button("Apply")!.disabled).toBe(true);
  pick("On");
  pick("Same folder");
  expect(checked("On")).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(patches).toEqual([]);
  button("Apply")!.click();
  flushSync();
  await until(() => patches.length === 1);
  expect(patches[0]).toEqual({ url: "/api/hosts/h/instances/a", body: { createSession: true, spawnMode: "same-dir" } });
  await until(() => !button("Apply"));
});

test("while the change runs the dialog is busy and cannot apply twice", async () => {
  help = HELP;
  list = [inst({ settings: SETTINGS })];
  patchAnswer = () => new Promise(() => {});
  await openSettings();
  pick("Worktree");
  button("Apply")!.click();
  flushSync();
  await until(() => patches.length === 1);
  await until(() => button("Applying...")?.disabled === true);
  expect(document.body.textContent).toContain("This can take up to a minute.");
  button("Applying...")!.click();
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(patches.length).toBe(1);
});

test("a 409 shows the node reason and says that the old settings stay", async () => {
  help = HELP;
  list = [inst({ settings: SETTINGS })];
  patchAnswer = () =>
    new Response(
      JSON.stringify({ error: "The folder is not a git repository.", code: "settings_failed", settings: SETTINGS }),
      { status: 409 },
    );
  await openSettings();
  pick("Worktree");
  button("Apply")!.click();
  flushSync();
  await until(() => !!document.querySelector("[role=alert]"));
  const alert = document.querySelector("[role=alert]")!.textContent!;
  expect(alert).toContain("The folder is not a git repository.");
  expect(alert).toContain("The old settings stay.");
  // The alert shows a moment before the mutation leaves the pending state, while the button still says "Applying...".
  await until(() => !!button("Apply"));
});

test("a network error shows an error and keeps the dialog open", async () => {
  help = HELP;
  list = [inst({ settings: SETTINGS })];

  patchAnswer = () => {
    throw new TypeError("Failed to fetch");
  };

  await openSettings();
  pick("Off");
  button("Apply")!.click();
  flushSync();
  await until(() => !!document.querySelector("[role=alert]"));
  // The alert shows a moment before the mutation leaves the pending state, while the button still says "Applying...".
  await until(() => !!button("Apply"));
  expect(button("Apply")!.disabled).toBe(false);
});

test("node text renders as text, never as HTML", async () => {
  help = {
    settings: [
      {
        ...HELP.settings[0],
        label: "<b>bold</b>",
        values: [
          { value: true, label: "On", explanation: "<img src=x onerror=alert(1)>" },
          HELP.settings[0]!.values[1],
        ],
      },
      HELP.settings[1],
    ],
  };
  list = [inst({ settings: SETTINGS })];
  await openSettings();
  expect(document.body.textContent).toContain("<img src=x onerror=alert(1)>");
  expect(document.body.textContent).toContain("<b>bold</b>");
  expect(document.querySelector("img")).toBeNull();
  expect(document.querySelector("b")).toBeNull();
});

test("the instance settings fields show Allow SSH requests off by default", async () => {
  help = {
    settings: [
      ...HELP.settings,
      {
        key: "sshRequests",
        label: "Allow SSH requests",
        values: [
          { value: false, label: "Off", explanation: "Node text for ssh off." },
          { value: true, label: "On", explanation: "Node text for ssh on." },
        ],
      },
    ],
  };
  list = [inst({ settings: SETTINGS })];
  await openSettings();
  const text = document.body.textContent!;
  expect(text).toContain("Allow SSH requests");
  expect(text).toContain("Node text for ssh on.");
  const ssh = document.querySelector<HTMLElement>('[aria-label="Allow SSH requests"]')!;
  const inGroup = (label: string) =>
    [...ssh.querySelectorAll("label")]
      .find((item) => item.querySelector("[data-slot=field-title]")?.textContent?.trim() === label)!
      .querySelector<HTMLButtonElement>("[role=radio]")!;
  expect(inGroup("Off").getAttribute("aria-checked")).toBe("true");
  expect(button("Apply")!.disabled).toBe(true);
  inGroup("On").click();
  flushSync();
  button("Apply")!.click();
  flushSync();
  await until(() => patches.length === 1);
  expect(patches[0]!.body).toEqual({ sshRequests: true });
});

test("the instance settings fields show Allow sudo requests and send sudoRequests", async () => {
  help = {
    settings: [
      ...HELP.settings,
      {
        key: "sudoRequests",
        label: "Allow sudo requests",
        values: [
          { value: false, label: "Off", explanation: "Node text for sudo off." },
          { value: true, label: "On", explanation: "Node text for sudo on." },
        ],
      },
    ],
  };
  list = [inst({ settings: SETTINGS })];
  await openSettings();
  expect(document.body.textContent).toContain("Node text for sudo on.");
  const group = document.querySelector<HTMLElement>('[aria-label="Allow sudo requests"]')!;
  const inGroup = (label: string) =>
    [...group.querySelectorAll("label")]
      .find((item) => item.querySelector("[data-slot=field-title]")?.textContent?.trim() === label)!
      .querySelector<HTMLButtonElement>("[role=radio]")!;
  expect(inGroup("Off").getAttribute("aria-checked")).toBe("true");
  inGroup("On").click();
  flushSync();
  button("Apply")!.click();
  flushSync();
  await until(() => patches.length === 1);
  expect(patches[0]!.body).toEqual({ sudoRequests: true });
});

test("the back chevron of the logs dialog has a tooltip", async () => {
  await show();
  await openLogs();
  expect(logsDialog()!.querySelector('button[aria-label="Close"]')!.getAttribute("title")).toBe("Close");
});

test("the card shows the memory after the user and the uptime", async () => {
  list = [inst({ memory: 314572800 })];
  const shown = await show();
  await until(() => !!shown.textContent?.includes("bob · up 3h 1m · 300 MB"));
});
