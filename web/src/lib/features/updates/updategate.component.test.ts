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
  releases: [{ version: "1.3.0", name: "", body, url: "u", publishedAt: "2026-11-12T10:00:00Z" }],
  complete: true,
  breaking: false,
  manual: false,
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

function show(hosts: HostInfo[], full = true) {
  const target = document.createElement("div");
  document.body.append(target);
  const onrun = vi.fn();
  const mounted = mount(UpdateBannerHarness, { target, props: { hosts, full, onrun } });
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
const buttons = (target: HTMLElement, text: string) =>
  Array.from(target.querySelectorAll<HTMLButtonElement>("button")).filter(
    (button) => button.textContent?.trim() === text,
  );
const button = (target: HTMLElement, text: string) => buttons(target, text)[0]!;
const ticks = (target: HTMLElement) => Array.from(target.querySelectorAll<HTMLElement>('[role="checkbox"]'));

test("the notice has one View updates link and no update button", () => {
  answer = async () => notes();
  const { target } = show([hub(), node("n1", "1.1.0")], false);
  const links = Array.from(target.querySelectorAll("a")).filter((link) => link.textContent?.trim() === "View updates");
  expect(links.length).toBe(1);
  expect(links[0]!.getAttribute("href")).toMatch(/\/updates$/);
  expect(target.textContent).not.toContain("Update hub");
  expect(target.textContent).not.toContain("Update all nodes");
});

test("breaking: notes show and the button needs the tick", async () => {
  answer = async () => notes({ breaking: true });
  const { target, onrun } = show([hub()]);
  await settle(() => expect(target.textContent).toContain("do the step"));
  expect(button(target, "Update hub").disabled).toBe(true);
  expect(target.textContent).toContain("I read the steps");
  ticks(target)[0]!.click();
  flushSync();
  expect(button(target, "Update hub").disabled).toBe(false);
  button(target, "Update hub").click();
  await settle(() => expect(onrun).toHaveBeenCalledWith("local", undefined));
});

test("manual: locked, no tick", async () => {
  answer = async () => notes({ manual: true, breaking: true });
  const { target } = show([hub()]);
  await settle(() => expect(target.textContent).toContain("claude-rc node update"));
  expect(button(target, "Update hub").disabled).toBe(true);
  expect(ticks(target).length).toBe(0);
  expect(target.textContent).not.toContain("I read the steps");
});

test("failed notes need the tick", async () => {
  answer = async () => {
    throw new Error("boom");
  };

  const { target } = show([hub()]);
  await settle(() => expect(ticks(target).length).toBe(1));
  expect(button(target, "Update hub").disabled).toBe(true);
  ticks(target)[0]!.click();
  flushSync();
  expect(button(target, "Update hub").disabled).toBe(false);
});

test("one locked node locks Update all nodes, and the other node keeps its button", async () => {
  answer = async (from) => notes({ manual: from === "1.0.0" });
  const { target } = show([currentHub, node("n1", "1.0.0"), node("n2", "1.1.0")]);
  await settle(() => {
    const [first, second] = buttons(target, "Update to 1.2.0");
    expect(first!.disabled).toBe(true);
    expect(second!.disabled).toBe(false);
  });
  expect(button(target, "Update all nodes").disabled).toBe(true);
});

test("failed notes of one node make Update all nodes need that tick", async () => {
  answer = async (from) => {
    if (from === "1.0.0") throw new Error("boom");
    return notes();
  };

  const { target } = show([currentHub, node("n1", "1.0.0"), node("n2", "1.1.0")]);
  await settle(() => expect(ticks(target).length).toBe(1));
  await settle(() => expect(buttons(target, "Update to 1.2.0")[1]!.disabled).toBe(false));
  expect(button(target, "Update all nodes").disabled).toBe(true);
  ticks(target)[0]!.click();
  flushSync();
  expect(button(target, "Update all nodes").disabled).toBe(false);
});

test("a new target clears the tick", async () => {
  answer = async () => notes({ breaking: true });
  const { target, mounted } = show([hub()]);
  await settle(() => expect(ticks(target).length).toBe(1));
  ticks(target)[0]!.click();
  flushSync();
  expect(button(target, "Update hub").disabled).toBe(false);
  (mounted as unknown as { setHosts: (hosts: HostInfo[]) => void }).setHosts([hub("1.4.0")]);
  flushSync();
  await settle(() => expect(ticks(target)[0]?.getAttribute("aria-checked")).toBe("false"));
  expect(button(target, "Update hub").disabled).toBe(true);
});

test("a tick for missing notes does not count after the notes load with breaking changes", async () => {
  let fail = true;

  answer = async () => {
    if (fail) throw new Error("boom");

    return notes({ breaking: true });
  };

  const { target } = show([hub()]);
  await settle(() => expect(ticks(target).length).toBe(1));
  ticks(target)[0]!.click();
  flushSync();
  fail = false;
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await settle(() => expect(target.textContent).toContain("do the step"));
  expect(button(target, "Update hub").disabled).toBe(true);
  focusManager.setFocused(undefined);
});
