// @vitest-environment jsdom
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import NodeFilter from "./NodeFilter.svelte";
import type { HostInfo } from "./api";

const host = (id: string, options: Partial<HostInfo> = {}): HostInfo => ({
  id,
  name: `name-${id}`,
  status: "ok",
  ...options,
});
const open: Array<() => void> = [];
afterEach(() => {
  for (const url of open.splice(0)) url();
  document.body.innerHTML = "";
});

function show(props: Partial<ComponentProps<typeof NodeFilter>>) {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(NodeFilter, {
    target,
    props: {
      hosts: [host("a"), host("b"), host("c")],
      selected: [],
      ontoggle: () => {},
      onclear: () => {},
      ...props,
    },
  });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

const trigger = () => document.querySelector('button[aria-label="Filter by node"]') as HTMLButtonElement | null;

// bits-ui opens a menu on pointer down and selects an item on pointer up, so the test sends the events of a mouse click.
const value = (el: Element, ...types: string[]) => {
  for (const type of types)
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", button: 0 }));
};

async function openMenu() {
  value(trigger()!, "pointerdown");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
}

const items = () => [...document.querySelectorAll('[role="menuitemcheckbox"]')] as HTMLElement[];
const item = (text: string) => items().find((index) => index.textContent?.includes(text))!;

const pick = (el: HTMLElement) => {
  value(el, "pointermove", "pointerdown", "pointerup");
  el.click();
};

test("renders nothing for one host", () => {
  show({ hosts: [host("a")] });
  expect(trigger()).toBeNull();
});

test("the button text is at the left and the chevron at the right when the button is wide", () => {
  show({});
  expect(trigger()!.className).toContain("justify-between");
  expect(trigger()!.className).not.toContain("justify-center");
});

test("the button has no value when nothing is selected", () => {
  show({});
  expect(trigger()!.textContent!.trim()).toBe("Nodes");
});

test("the button names one selected node and counts several", () => {
  show({ selected: ["b"] });
  expect(trigger()!.textContent).toContain("Nodes: name-b");
  document.body.innerHTML = "";
  show({ selected: ["a", "c"] });
  expect(trigger()!.textContent).toContain("Nodes: 2 of 3");
});

test("the menu has All nodes checked when nothing is selected, and a checkbox for each node", async () => {
  show({});
  await openMenu();
  expect(items().map((index) => index.textContent!.trim())).toEqual(["All nodes", "name-a", "name-b", "name-c"]);
  expect(item("All nodes").getAttribute("aria-checked")).toBe("true");
  expect(item("name-a").getAttribute("aria-checked")).toBe("false");
});

test("a selected node is checked and All nodes is not", async () => {
  show({ selected: ["b"] });
  await openMenu();
  expect(item("All nodes").getAttribute("aria-checked")).toBe("false");
  expect(item("name-b").getAttribute("aria-checked")).toBe("true");
});

test("a click on a node calls ontoggle once with the host id and keeps the menu open", async () => {
  const ontoggle = vi.fn();
  show({ ontoggle });
  await openMenu();
  pick(item("name-b"));
  await vi.waitFor(() => expect(ontoggle).toHaveBeenCalledTimes(1));
  expect(ontoggle).toHaveBeenCalledWith("b");
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});

test("a click on All nodes calls onclear once", async () => {
  const onclear = vi.fn();
  show({ selected: ["a"], onclear });
  await openMenu();
  pick(item("All nodes"));
  await vi.waitFor(() => expect(onclear).toHaveBeenCalledTimes(1));
});

test("each node shows a status dot, and an offline node can still be ticked", async () => {
  const ontoggle = vi.fn();
  show({ hosts: [host("a"), host("b", { status: "offline" }), host("c", { status: "restarting" })], ontoggle });
  await openMenu();
  const dot = (text: string) => item(text).querySelector('[role="img"]');
  expect(dot("name-a")!.getAttribute("aria-label")).toBe("Status: ok");
  expect(dot("name-a")!.className).toContain("bg-success");
  expect(dot("name-b")!.getAttribute("aria-label")).toBe("Status: offline");
  expect(dot("name-b")!.className).toContain("bg-destructive");
  expect(dot("name-c")!.className).toContain("bg-warning");
  // The status is the dot, not text.
  expect(item("name-b").textContent!.trim()).toBe("name-b");
  expect(item("All nodes").querySelector('[role="img"]')).toBeNull();
  pick(item("name-b"));
  await vi.waitFor(() => expect(ontoggle).toHaveBeenCalledWith("b"));
});
