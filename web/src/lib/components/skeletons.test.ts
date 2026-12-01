// @vitest-environment jsdom
import { flushSync, mount, unmount, type Component } from "svelte";
import { afterEach, expect, test } from "vitest";
import CardSkeleton from "./CardSkeleton.svelte";
import LinesSkeleton from "./LinesSkeleton.svelte";
import RowsSkeleton from "./RowsSkeleton.svelte";

const open: Array<() => void> = [];
afterEach(() => {
  for (const item of open.splice(0)) item();
  document.body.innerHTML = "";
});

function show(component: Component<{ label: string; count?: number }>, props: { label: string; count?: number }) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(component, { target, props });
  open.push(() => unmount(mounted));
  flushSync();
  return target;
}

const shapes = [
  { name: "CardSkeleton", component: CardSkeleton, item: '[data-slot="card-skeleton"]', fallback: 6 },
  { name: "RowsSkeleton", component: RowsSkeleton, item: '[data-slot="rows-skeleton-row"]', fallback: 3 },
  { name: "LinesSkeleton", component: LinesSkeleton, item: "[data-line]", fallback: 4 },
];

for (const { name, component, item, fallback } of shapes) {
  test(`${name} is a busy status that a screen reader hears by its label`, () => {
    const status = show(component, { label: "Loading things" }).querySelector('[role="status"]')!;
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(status.querySelector(".sr-only")!.textContent).toBe("Loading things");
  });

  test(`${name} hides the bars from a screen reader`, () => {
    const status = show(component, { label: "Loading things" }).querySelector('[role="status"]')!;
    const hidden = status.querySelector('[aria-hidden="true"]')!;
    expect(hidden.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    expect(status.querySelector(".sr-only")!.closest('[aria-hidden="true"]')).toBeNull();
  });

  test(`${name} shows the count it gets, and a default without one`, () => {
    expect(show(component, { label: "Loading things", count: 2 }).querySelectorAll(item)).toHaveLength(2);
    expect(show(component, { label: "Loading things" }).querySelectorAll(item)).toHaveLength(fallback);
  });

  test(`${name} pulses only for a reader who accepts motion`, () => {
    const bars = [...show(component, { label: "Loading things" }).querySelectorAll('[data-slot="skeleton"]')];
    expect(bars.length).toBeGreaterThan(0);

    for (const bar of bars) {
      expect(bar.classList).toContain("motion-safe:animate-pulse");
      expect(bar.classList).not.toContain("animate-pulse");
    }
  });
}

test("CardSkeleton uses the card grid, so the columns match the real cards", () => {
  const list = show(CardSkeleton, { label: "Loading things" }).querySelector('ul[data-slot="card-grid"]')!;
  expect(list.parentElement!.classList).toContain("@container/cards");
});
