// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import ResponsiveSheetHarness from "./ResponsiveSheetHarness.svelte";

const open: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show() {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(ResponsiveSheetHarness, { target });
  open.push(() => unmount(item));
  flushSync();
}

function wide() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
}

const content = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;

test("a narrow screen gets the bottom sheet", () => {
  vi.stubGlobal("matchMedia", undefined);
  show();
  expect(content().dataset.side).toBe("bottom");
  expect(content().classList.contains("rounded-t-2xl")).toBe(true);
});

test("a wide screen gets a panel on the right", () => {
  wide();
  show();
  expect(content().dataset.side).toBe("right");
  expect(content().classList.contains("max-w-md")).toBe(true);
  expect(content().classList.contains("rounded-t-2xl")).toBe(false);
});

test("the content and the close button render on both sides", () => {
  for (const isWide of [false, true]) {
    if (isWide) wide();
    else vi.stubGlobal("matchMedia", undefined);
    show();
    expect(document.body.textContent).toContain("Body");
    expect(document.querySelector('[data-slot="sheet-close"]')).not.toBeNull();
    for (const close of open.splice(0)) close();
    document.body.innerHTML = "";
  }
});
