// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import Branch from "~icons/tabler/git-branch";
import SessionLine from "./SessionLine.svelte";

const open: Array<() => void> = [];
afterEach(() => {
  for (const url of open.splice(0)) url();
  document.body.innerHTML = "";
});

function show(text: string) {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(SessionLine, { target, props: { mark: "branch", icon: Branch, label: "Branch", text } });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

test("the line is a button with the full name for a screen reader, and the popover opens on a click", async () => {
  const long = "feature/" + "a".repeat(100);
  const target = show(long);
  const trigger = target.querySelector<HTMLButtonElement>("[data-session-branch]")!;
  expect(trigger.tagName).toBe("BUTTON");
  expect(trigger.getAttribute("aria-label")).toBe(`Branch: ${long}`);
  expect(trigger.querySelector("span")!.className).toContain("truncate");
  expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  trigger.click();
  flushSync();
  await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')?.textContent).toContain(long));
});
