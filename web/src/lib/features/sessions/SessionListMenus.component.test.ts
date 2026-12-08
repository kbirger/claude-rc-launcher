// @vitest-environment jsdom
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_OPTIONS, type ListOptions } from "./listoptions";
import SessionFilterMenu from "./SessionFilterMenu.svelte";
import SessionSortMenu from "./SessionSortMenu.svelte";

const open: Array<() => void> = [];
afterEach(() => {
  for (const url of open.splice(0)) url();
  document.body.innerHTML = "";
});

function mountMenu<Props extends Record<string, unknown>>(component: never, props: Props) {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(component, { target, props });
  open.push(() => unmount(item));
  flushSync();
}

const showFilter = (props: Partial<ComponentProps<typeof SessionFilterMenu>> = {}) =>
  mountMenu(SessionFilterMenu as never, { options: DEFAULT_OPTIONS, ontoggle: () => {}, onclear: () => {}, ...props });
const showSort = (props: Partial<ComponentProps<typeof SessionSortMenu>> = {}) =>
  mountMenu(SessionSortMenu as never, { options: DEFAULT_OPTIONS, onsort: () => {}, ongroup: () => {}, ...props });
const withOptions = (over: Partial<ListOptions>): ListOptions => ({ ...DEFAULT_OPTIONS, ...over });

const trigger = (label: string) => document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
const FILTER = "Filter sessions by state and type";
const SORT = "Sort sessions";

// bits-ui opens a menu on pointer down and selects an item on pointer up, so the test sends the events of a mouse click.
const send = (el: Element, ...types: string[]) => {
  for (const type of types)
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", button: 0 }));
};

async function openMenu(label: string) {
  send(trigger(label)!, "pointerdown");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
}

const entries = () => [...document.querySelectorAll('[role^="menuitem"]')] as HTMLElement[];
const entry = (text: string) => entries().find((candidate) => candidate.textContent?.trim() === text)!;

const pick = (el: HTMLElement) => {
  send(el, "pointermove", "pointerdown", "pointerup");
  el.click();
};

test("the filter button has no dot with the default options and a dot when a filter is on", () => {
  showFilter();
  expect(trigger(FILTER)!.querySelector("[data-active]")).toBeNull();
  document.body.innerHTML = "";
  showFilter({ options: withOptions({ status: ["busy"] }) });
  expect(trigger(FILTER)!.querySelector("[data-active]")).not.toBeNull();
});

const described = (label: string) => {
  const id = trigger(label)!.getAttribute("aria-describedby");
  return id ? document.getElementById(id)?.textContent?.trim() : undefined;
};

test("a screen reader hears that a filter or a sort is on", () => {
  showFilter();
  expect(described(FILTER)).toBeUndefined();
  document.body.innerHTML = "";
  showFilter({ options: withOptions({ status: ["busy"], type: ["server", "script"] }) });
  expect(described(FILTER)).toBe("3 filters on");
  document.body.innerHTML = "";
  showSort();
  expect(described(SORT)).toBeUndefined();
  document.body.innerHTML = "";
  showSort({ options: withOptions({ sort: "memory", grouped: false }) });
  expect(described(SORT)).toBe("Sorted by memory, not grouped");
  document.body.innerHTML = "";
  showSort({ options: withOptions({ grouped: false }) });
  expect(described(SORT)).toBe("Sorted by recent activity, not grouped");
});

test("the filter menu lists the two parts and their choices", async () => {
  showFilter();
  await openMenu(FILTER);
  const text = document.querySelector('[role="menu"]')!.textContent!;
  for (const label of ["Status", "Type"]) expect(text).toContain(label);
  expect(entries().map((candidate) => candidate.textContent?.trim())).toEqual([
    "Busy",
    "Idle",
    "Offline",
    "Remote control",
    "Server",
    "Background",
    "Terminal",
    "Script",
    "Clear filters",
  ]);
});

test("a checked choice shows as checked", async () => {
  showFilter({ options: withOptions({ type: ["server"] }) });
  await openMenu(FILTER);
  expect(entry("Server").getAttribute("aria-checked")).toBe("true");
  expect(entry("Busy").getAttribute("aria-checked")).toBe("false");
});

test("a choice calls ontoggle with its part and key", async () => {
  const ontoggle = vi.fn();
  showFilter({ ontoggle });
  await openMenu(FILTER);
  pick(entry("Busy"));
  expect(ontoggle).toHaveBeenCalledWith("status", "busy");
  pick(entry("Remote control"));
  expect(ontoggle).toHaveBeenCalledWith("type", "remote-control");
});

test("Clear filters calls onclear", async () => {
  const onclear = vi.fn();
  showFilter({ onclear, options: withOptions({ status: ["idle"] }) });
  await openMenu(FILTER);
  pick(entry("Clear filters"));
  expect(onclear).toHaveBeenCalledTimes(1);
});

test("the sort button has a dot when the sort or the grouping is not the default", () => {
  showSort();
  expect(trigger(SORT)!.querySelector("[data-active]")).toBeNull();
  document.body.innerHTML = "";
  showSort({ options: withOptions({ grouped: false }) });
  expect(trigger(SORT)!.querySelector("[data-active]")).not.toBeNull();
});

test("the sort menu has two orders and the grouping switch", async () => {
  showSort({ options: withOptions({ sort: "memory" }) });
  await openMenu(SORT);
  expect(entry("Recent activity").getAttribute("role")).toBe("menuitemradio");
  expect(entry("Recent activity").getAttribute("aria-checked")).toBe("false");
  expect(entry("Memory, highest first").getAttribute("aria-checked")).toBe("true");
  expect(entry("Group by node and instance").getAttribute("role")).toBe("menuitemcheckbox");
  expect(entry("Group by node and instance").getAttribute("aria-checked")).toBe("true");
});

test("choosing an order and the switch call onsort and ongroup", async () => {
  const onsort = vi.fn();
  const ongroup = vi.fn();
  showSort({ onsort, ongroup });
  await openMenu(SORT);
  pick(entry("Memory, highest first"));
  expect(onsort).toHaveBeenCalledWith("memory");
  await openMenu(SORT);
  pick(entry("Group by node and instance"));
  expect(ongroup).toHaveBeenCalledWith(false);
});
