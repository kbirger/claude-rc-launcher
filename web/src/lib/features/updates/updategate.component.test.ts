// @vitest-environment jsdom
import { focusManager } from "@tanstack/svelte-query";
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import type { HostInfo } from "../hosts";
import type { ReleaseNotes } from "./api";
import UpdateBannerHarness from "./UpdateBannerHarness.svelte";

let answer: (from: string, to: string) => Promise<ReleaseNotes>;
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  getReleaseNotes: (from: string, to: string) => answer(from, to),
}));

const open: Array<() => void> = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

const notes = (over: Partial<ReleaseNotes> = {}, body = "do the step"): ReleaseNotes => ({
  releases: [
    {
      version: "1.3.0",
      name: "",
      body: "### Features\n- a feature line",
      url: "u",
      publishedAt: "2026-11-12T10:00:00Z",
      ...(over.breaking ? { breakingSteps: body } : {}),
      ...(over.manual ? { manualSteps: body } : {}),
      ...(over.manualHub ? { manualHubSteps: "hub only step" } : {}),
      ...(over.manualNode ? { manualNodeSteps: "node only step" } : {}),
    },
  ],
  complete: true,
  breaking: false,
  manual: false,
  manualHub: false,
  manualNode: false,
  ...over,
});
const hub = (target = "1.3.0"): HostInfo => ({
  id: "local",
  name: "hub",
  status: "ok",
  version: "1.2.0",
  clientVersion: "1.2.0",
  target,
  stale: true,
});
const node = (id: string, version: string): HostInfo => ({
  id,
  name: id,
  status: "ok",
  version,
  target: "1.2.0",
  stale: true,
});
const currentHub: HostInfo = { id: "local", name: "hub", status: "ok", version: "1.2.0", clientVersion: "1.2.0" };

function show(hosts: HostInfo[], full = true, canRun = true) {
  const target = document.createElement("div");
  document.body.append(target);
  const onrun = vi.fn();
  const mounted = mount(UpdateBannerHarness, { target, props: { hosts, full, canRun, onrun } });
  open.push(() => {
    void unmount(mounted);
    target.remove();
  });
  flushSync();
  return { target, onrun, mounted };
}

const settle = (check: () => void) =>
  vi.waitFor(() => {
    flushSync();
    check();
  });
// The dialog is drawn in document.body, so the queries below look there.
const buttons = (text: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter(
    (button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === text,
  );
const button = (text: string) => buttons(text)[0]!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const inDialog = (text: string) => buttons(text).find((candidate) => dialog()?.contains(candidate));
const tickBox = () => dialog()?.querySelector<HTMLButtonElement>('[role="checkbox"]');

async function openDialog(label: string) {
  await settle(() => expect(button(label)).toBeDefined());
  button(label).click();
  await settle(() => expect(dialog()).not.toBeNull());
}

test("the notice has one View updates link and no update button", () => {
  answer = async () => notes();
  const { target } = show([hub(), node("n1", "1.1.0")], false);
  const links = Array.from(target.querySelectorAll("a")).filter((link) => link.textContent?.trim() === "View updates");
  expect(links.length).toBe(1);
  expect(links[0]!.getAttribute("href")).toMatch(/\/updates$/);
  expect(target.textContent).not.toContain("Update hub");
  expect(target.textContent).not.toContain("Update all nodes");
});

test("a plain update runs from its row", async () => {
  answer = async () => notes();
  const { onrun } = show([hub()]);
  await settle(() => expect(button("Update hub").disabled).toBe(false));
  button("Update hub").click();
  await settle(() => expect(onrun).toHaveBeenCalledWith("local", undefined));
});

test("breaking: the dialog shows only the steps and needs the tick", async () => {
  answer = async () => notes({ breaking: true });
  const { target, onrun } = show([hub()]);
  await settle(() => expect(target.textContent).toContain("Breaking change"));
  expect(target.textContent).not.toContain("do the step");
  await openDialog("Review and update");
  await settle(() => expect(dialog()!.textContent).toContain("do the step"));
  expect(dialog()!.textContent).not.toContain("a feature line");
  expect(inDialog("Update hub")!.disabled).toBe(true);
  tickBox()!.click();
  flushSync();
  inDialog("Update hub")!.click();
  await settle(() => expect(onrun).toHaveBeenCalledWith("local", undefined));
});

test("closing the dialog drops the tick", async () => {
  answer = async () => notes({ breaking: true });
  show([hub()]);
  await openDialog("Review and update");
  tickBox()!.click();
  flushSync();
  inDialog("Cancel")!.click();
  await settle(() => expect(dialog()).toBeNull());
  await openDialog("Review and update");
  expect(tickBox()!.getAttribute("aria-checked")).toBe("false");
});

test("long steps must be scrolled to the end before the tick works", async () => {
  const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-steps") ? 500 : 0;
  });
  answer = async () => notes({ breaking: true });
  show([hub()]);
  await openDialog("Review and update");
  await settle(() => expect(tickBox()!.disabled).toBe(true));
  const steps = dialog()!.querySelector<HTMLElement>("[data-steps]")!;
  steps.scrollTop = 500;
  steps.dispatchEvent(new Event("scroll"));
  await settle(() => expect(tickBox()!.disabled).toBe(false));
  height.mockRestore();
});

test("manual: the dialog has no tick and no update button", async () => {
  answer = async () => notes({ manual: true, breaking: true });
  show([hub()]);
  await openDialog("See steps");
  await settle(() => expect(dialog()!.textContent).toContain("do the step"));
  expect(dialog()!.textContent).not.toContain("claude-rc node update");
  expect(tickBox()).toBeNull();
  expect(inDialog("Update hub")).toBeUndefined();
});

test("failed notes: the dialog links the release page and needs the tick", async () => {
  answer = async () => {
    throw new Error("boom");
  };

  show([hub()]);
  await openDialog("Review and update");
  expect(dialog()!.querySelector("a")?.getAttribute("href")).toContain("/releases/tag/v1.3.0");
  expect(inDialog("Update hub")!.disabled).toBe(true);
  tickBox()!.click();
  flushSync();
  expect(inDialog("Update hub")!.disabled).toBe(false);
});

test("one locked node locks Update all nodes and says why, and the other node keeps its button", async () => {
  answer = async (from) => notes({ manual: from === "1.0.0" });
  const { target } = show([currentHub, node("n1", "1.0.0"), node("n2", "1.1.0")]);
  await settle(() => expect(button("Update n2").disabled).toBe(false));
  await settle(() => expect(button("See steps")).toBeDefined());
  expect(button("Update all nodes").disabled).toBe(true);
  expect(target.textContent).toContain("Locked: n1 needs a manual update.");
});

test("a node that needs a review keeps Update all nodes off", async () => {
  answer = async (from) => notes({ breaking: from === "1.0.0" });
  const { target } = show([currentHub, node("n1", "1.0.0"), node("n2", "1.1.0")]);
  await settle(() => expect(target.textContent).toContain("Review n1 first."));
  expect(button("Update all nodes").disabled).toBe(true);
});

test("a new target closes the dialog and its tick", async () => {
  answer = async () => notes({ breaking: true });
  const { mounted } = show([hub()]);
  await openDialog("Review and update");
  tickBox()!.click();
  flushSync();
  (mounted as unknown as { setHosts: (hosts: HostInfo[]) => void }).setHosts([hub("1.4.0")]);
  flushSync();
  await settle(() => expect(dialog()).toBeNull());
  await openDialog("Review and update");
  expect(tickBox()!.getAttribute("aria-checked")).toBe("false");
});

test("a dialog for missing notes starts over when the notes load with breaking changes", async () => {
  let fail = true;

  answer = async () => {
    if (fail) throw new Error("boom");

    return notes({ breaking: true });
  };

  show([hub()]);
  await openDialog("Review and update");
  tickBox()!.click();
  flushSync();
  fail = false;
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await settle(() => expect(document.body.textContent).toContain("do the step"));
  expect(tickBox()?.getAttribute("aria-checked") ?? "false").toBe("false");
  focusManager.setFocused(undefined);
});

test("a node dialog shows the node steps and not the hub steps", async () => {
  answer = async () => notes({ manualHub: true, manualNode: true });
  show([currentHub, node("n1", "1.0.0")]);
  await openDialog("See steps");
  await settle(() => expect(dialog()!.textContent).toContain("node only step"));
  expect(dialog()!.textContent).not.toContain("hub only step");
});

test("a hub step does not lock a node", async () => {
  answer = async () => notes({ manualHub: true });
  show([currentHub, node("n1", "1.0.0")]);
  await settle(() => expect(button("Update n1").disabled).toBe(false));
});

test("the hub and the nodes are one list with the versions of each", async () => {
  answer = async () => notes();
  const { target } = show([hub(), node("n1", "1.1.0")]);
  await settle(() => expect(button("Update n1").disabled).toBe(false));
  const list = target.querySelector('ul[aria-label="Pending updates"]')!;
  expect(list.querySelectorAll("li").length).toBe(2);
  expect(list.textContent).toContain("1.2.0 → 1.3.0");
  expect(list.textContent).toContain("1.1.0 → 1.2.0");
  expect(button("Update hub").textContent?.trim()).toBe("Update");
  expect(target.textContent).not.toContain("Out of date nodes");
});

const refetch = () => {
  focusManager.setFocused(false);
  focusManager.setFocused(true);
};

const setHosts = (mounted: unknown, hosts: HostInfo[]) => {
  (mounted as { setHosts: (next: HostInfo[]) => void }).setHosts(hosts);
  flushSync();
};

test("an open dialog closes while the notes of a new range load", async () => {
  let hang = false;
  answer = () => (hang ? new Promise<ReleaseNotes>(() => {}) : Promise.resolve(notes({ breaking: true })));
  const { mounted, onrun } = show([currentHub, node("n1", "1.0.0")]);
  await openDialog("Review and update");
  hang = true;
  setHosts(mounted, [currentHub, node("n1", "1.0.5")]);
  await settle(() => expect(dialog()).toBeNull());
  expect(onrun).not.toHaveBeenCalled();
});

test("new step text for the same release drops the tick and shows the new text", async () => {
  let text = "old step";
  answer = async () => notes({ breaking: true }, text);
  show([hub()]);
  await openDialog("Review and update");
  await settle(() => expect(tickBox()!.disabled).toBe(false));
  tickBox()!.click();
  flushSync();
  text = "new step";
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
  refetch();
  await settle(() => expect(dialog()!.textContent).toContain("new step"));
  expect(tickBox()!.getAttribute("aria-checked")).toBe("false");
  vi.restoreAllMocks();
  focusManager.setFocused(undefined);
});

test("the tick waits until the steps are drawn", async () => {
  answer = async () => notes({ breaking: true });
  show([hub()]);
  await openDialog("Review and update");
  // The markdown renderer loads on demand: until the text is there, nothing can be confirmed.
  if (!dialog()!.textContent!.includes("do the step")) expect(tickBox()!.disabled).toBe(true);
  await settle(() => expect(tickBox()!.disabled).toBe(false));
  expect(dialog()!.textContent).toContain("do the step");
});

test("a resize measures long steps again", async () => {
  let full = 500;
  const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-steps") ? full : 0;
  });
  answer = async () => notes({ breaking: true });
  show([hub()]);
  await openDialog("Review and update");
  await settle(() => expect(dialog()!.textContent).toContain("do the step"));
  expect(tickBox()!.disabled).toBe(true);
  full = 0;
  window.dispatchEvent(new Event("resize"));
  await settle(() => expect(tickBox()!.disabled).toBe(false));
  height.mockRestore();
});

test("a user who cannot update can read breaking steps", async () => {
  answer = async () => notes({ breaking: true });
  show([hub()], true, false);
  await openDialog("See steps");
  await settle(() => expect(dialog()!.textContent).toContain("do the step"));
  expect(tickBox()).toBeNull();
  expect(inDialog("Update hub")).toBeUndefined();
});

test("Update all nodes stops at a node that got locked during the run", async () => {
  let lock = false;
  answer = async (from) => notes({ manual: lock && from === "1.1.5" });
  const { onrun, mounted } = show([currentHub, node("n1", "1.0.0"), node("n2", "1.1.0")]);

  let finish = () => {};

  onrun.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
  await settle(() => expect(button("Update all nodes").disabled).toBe(false));
  button("Update all nodes").click();
  await settle(() => expect(onrun).toHaveBeenCalledTimes(1));
  lock = true;
  setHosts(mounted, [currentHub, node("n1", "1.0.0"), node("n2", "1.1.5")]);
  await settle(() => expect(button("See steps")).toBeDefined());
  finish();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(onrun).toHaveBeenCalledTimes(1);
});

test("the dialog for missing notes survives a failed refetch, as after a visit to the release page", async () => {
  let calls = 0;

  answer = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 10));

    throw new Error("boom");
  };

  show([hub()]);
  await openDialog("Review and update");
  tickBox()!.click();
  flushSync();
  refetch();
  await settle(() => expect(calls).toBe(2));
  expect(dialog()).not.toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 30));
  flushSync();
  expect(tickBox()!.getAttribute("aria-checked")).toBe("true");
  focusManager.setFocused(undefined);
});
