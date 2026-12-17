// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import StepReturnBar from "./StepReturnBar.svelte";

const open: Array<() => void> = [];

afterEach(() => {
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
  document.cookie = "app_step=; max-age=0";
  vi.unstubAllGlobals();
});

function show() {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(StepReturnBar, { target });
  open.push(() => unmount(mounted));
  flushSync();
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

test("a normal tab shows no bar", () => {
  show();
  expect(document.querySelector("[data-step-return]")).toBeNull();
});

test("a step tab goes back to the app link with its result", () => {
  document.cookie = "app_step=step-1";
  vi.stubGlobal("location", { href: "/settings/ssh" });
  show();
  button("Back to the app")!.click();
  expect(location.href).toBe("io.github.kbirger.clauderc:/step?id=step-1&result=done");
  button("Cancel")!.click();
  expect(location.href).toBe("io.github.kbirger.clauderc:/step?id=step-1&result=cancelled");
});
