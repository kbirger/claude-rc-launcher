// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test } from "vitest";
import CardGridHarness from "./CardGridHarness.svelte";

const open: Array<() => void> = [];
afterEach(() => {
  for (const item of open.splice(0)) item();
  document.body.innerHTML = "";
});

function show() {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(CardGridHarness, { target });
  open.push(() => unmount(mounted));
  flushSync();
  return target;
}

test("the grid is a list with the items and the label it gets", () => {
  const list = show().querySelector('ul[aria-label="Things"]')!;
  expect([...list.children].map((item) => item.textContent)).toEqual(["One", "Two"]);
});

test("the columns follow the width of the container, not the window", () => {
  const list = show().querySelector('ul[aria-label="Things"]')!;
  expect(list.parentElement!.classList).toContain("@container/cards");
  for (const columns of [
    "@min-[40rem]/cards:grid-cols-2",
    "@min-[64rem]/cards:grid-cols-3",
    "@min-[90rem]/cards:grid-cols-4",
  ])
    expect(list.classList).toContain(columns);
});
