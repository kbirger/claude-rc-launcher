// @vitest-environment jsdom
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import InstanceFilter from "./InstanceFilter.svelte";
import type { InstanceGroup, NodeGroup } from "./sessiongroups";

const inst = (host: string, id: string, name: string): InstanceGroup => ({
  key: `${host}|${id}`,
  id,
  name,
  rows: [],
  running: 0,
});
const three: NodeGroup[] = [
  { id: "a", name: "aihub", instances: [inst("a", "x", "launcher"), inst("a", "y", "homelab")] },
  { id: "b", name: "kirhub", instances: [inst("b", "x", "dotfiles")] },
];

const open: Array<() => void> = [];
afterEach(() => {
  for (const url of open.splice(0)) url();
  document.body.innerHTML = "";
});

function show(props: Partial<ComponentProps<typeof InstanceFilter>>) {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(InstanceFilter, {
    target,
    props: { groups: three, selected: [], ontoggle: () => {}, onclear: () => {}, ...props },
  });
  open.push(() => unmount(item));
  flushSync();
  return target;
}

const trigger = () => document.querySelector('button[aria-label="Filter by instance"]') as HTMLButtonElement | null;

// bits-ui opens a menu on pointer down and selects an item on pointer up, so the test sends the events of a mouse click.
const send = (el: Element, ...types: string[]) => {
  for (const type of types)
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", button: 0 }));
};

async function openMenu() {
  send(trigger()!, "pointerdown");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
}

const items = () => [...document.querySelectorAll('[role="menuitemcheckbox"]')] as HTMLElement[];
const item = (text: string) => items().find((entry) => entry.textContent?.includes(text))!;

const pick = (el: HTMLElement) => {
  send(el, "pointermove", "pointerdown", "pointerup");
  el.click();
};

test("renders nothing for one instance", () => {
  show({ groups: [{ id: "a", name: "aihub", instances: [inst("a", "x", "launcher")] }] });
  expect(trigger()).toBeNull();
});

test("the button has no value when nothing is selected", () => {
  show({});
  expect(trigger()!.textContent!.trim()).toBe("Instances");
});

test("the button text is at the left and the chevron at the right when the button is wide", () => {
  show({});
  expect(trigger()!.className).toContain("justify-between");
  expect(trigger()!.className).not.toContain("justify-center");
});

test("the button names one selected instance and counts several", () => {
  show({ selected: ["b|x"] });
  expect(trigger()!.textContent).toContain("Instances: dotfiles");
  document.body.innerHTML = "";
  show({ selected: ["a|x", "b|x"] });
  expect(trigger()!.textContent).toContain("Instances: 2 of 3");
});

test("the menu has All instances, then a group per node with its instances", async () => {
  show({ selected: ["a|y"] });
  await openMenu();
  expect(items().map((entry) => entry.textContent!.trim())).toEqual([
    "All instances",
    "launcher",
    "homelab",
    "dotfiles",
  ]);
  const groups = [...document.querySelectorAll('[role="group"]')];
  expect(groups.map((group) => group.textContent!.replace(/\s+/g, " ").trim())).toEqual([
    "aihub launcher homelab",
    "kirhub dotfiles",
  ]);
  expect(item("All instances").getAttribute("aria-checked")).toBe("false");
  expect(item("homelab").getAttribute("aria-checked")).toBe("true");
});

test("a click on an instance calls ontoggle with its key", async () => {
  const ontoggle = vi.fn();
  show({ ontoggle });
  await openMenu();
  pick(item("dotfiles"));
  await vi.waitFor(() => expect(ontoggle).toHaveBeenCalledTimes(1));
  expect(ontoggle).toHaveBeenCalledWith("b|x");
});

test("a click on All instances calls onclear", async () => {
  const onclear = vi.fn();
  show({ selected: ["a|x"], onclear });
  await openMenu();
  pick(item("All instances"));
  await vi.waitFor(() => expect(onclear).toHaveBeenCalledTimes(1));
});
