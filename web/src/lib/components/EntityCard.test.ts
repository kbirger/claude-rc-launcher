// @vitest-environment jsdom
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import Stop from "~icons/tabler/player-stop";
import { stripLabel } from "./EntityCard.svelte";
import EntityCardHarness from "./EntityCardHarness.svelte";

const open: Array<() => void> = [];
afterEach(() => {
  for (const item of open.splice(0)) item();
  document.body.innerHTML = "";
});

function show(props: Partial<ComponentProps<typeof EntityCardHarness>> = {}) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(EntityCardHarness, { target, props });
  open.push(() => unmount(mounted));
  flushSync();
  return target;
}

const helper = (item: string) => document.querySelector(item) as HTMLElement | null;
const menuButton = () => document.querySelector('button[aria-label="More actions"]') as HTMLButtonElement | null;
const strip = () => helper('[data-slot="entity-card-actions"]');

// Bits UI opens the menu on pointerdown, or on a key press on the trigger.
function openMenu(label?: string) {
  const button = (label ? document.querySelector(`button[aria-label="${label}"]`) : menuButton()) as HTMLButtonElement;
  button.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
  );
  flushSync();
}

const items = () => [...document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];

const click = (el: HTMLElement) => {
  el.click();
  flushSync();
};

test("renders the title as a heading", () => {
  show();
  expect(helper("h3")?.textContent).toBe("Card name");
});

test("the title is one truncated line with the full text as its title", () => {
  show({ titleText: "Card name in full" });
  const htmlElement = helper("h3")!;
  expect(htmlElement.className).toContain("truncate");
  expect(htmlElement.className).toContain("min-w-0");
  expect(htmlElement.getAttribute("title")).toBe("Card name in full");
  expect(htmlElement.parentElement!.className).toContain("flex-1");
  expect(htmlElement.parentElement!.className).not.toContain("flex-wrap");
});

test("titleAside does not shrink and the editor fills the row", () => {
  show({ slots: ["titleAside", "titleEditor"] });
  expect(helper('[data-testid="aside"]')!.parentElement!.className).toContain("flex-none");
  expect(helper('[data-testid="editor"]')!.parentElement!.className).toContain("flex-1");
});

test("the strip has a fixed height and never wraps", () => {
  show({ slots: ["actions", "actionsEnd"] });
  expect(strip()!.className).toContain("h-12");
  expect(strip()!.className).toContain("flex-nowrap");
  expect(strip()!.className).not.toMatch(/(^|\s)flex-wrap/);
  expect(strip()!.className).toContain("@container/strip");
  const left = helper('[data-testid="actions"]')!.parentElement!;
  expect(left.className).not.toContain("flex-wrap");
  expect(left.className).toContain("min-w-0");
  expect(helper('[data-testid="actionsEnd"]')!.parentElement!.className).toContain("flex-none");
});

test("stripLabel hides the text but keeps the accessible name", () => {
  expect(stripLabel).toBe("sr-only @min-[18rem]/strip:not-sr-only");
});

test("the overflow trigger draws the vertical dots icon", () => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  // The start of the dots-vertical path of the Tabler set. unplugin-icons gives the svg no class to look for.
  expect(menuButton()!.querySelector("svg path")!.getAttribute("d")).toMatch(/^M11 12a1 1 0 1 0 2 0/);
});

test("renders subtitle, status, content, and actions in their slots", () => {
  show({ slots: ["subtitle", "status", "content", "actions", "actionsEnd"] });
  expect(helper('[data-testid="subtitle"]')?.textContent).toBe("Sub");
  expect(helper('[data-testid="status"]')?.textContent).toBe("Running");
  expect(document.body.textContent).toContain("pill one");
  const htmlElement = strip()!;
  expect(htmlElement.contains(helper('[data-testid="actions"]'))).toBe(true);
  expect(htmlElement.contains(helper('[data-testid="actionsEnd"]'))).toBe(true);
  // The status shares the header row with the title.
  expect(helper("h3")!.parentElement!.parentElement!.contains(helper('[data-testid="status"]'))).toBe(true);
});

test("draws no action strip without actions, actionsEnd, or overflow", () => {
  show({ slots: ["subtitle"] });
  expect(strip()).toBeNull();
});

test("draws no overflow button without items", () => {
  show({ overflow: [] });
  expect(menuButton()).toBeNull();
  expect(strip()).toBeNull();
});

test("the overflow button has the label and opens a menu with the items", () => {
  show({
    overflow: [
      { label: "Rename", onselect() {} },
      { label: "Delete", destructive: true, onselect() {} },
    ],
    overflowLabel: "Node actions",
  });
  expect(menuButton()).toBeNull();
  const element = document.querySelector('button[aria-label="Node actions"]');
  expect(element).not.toBeNull();
  expect(items()).toHaveLength(0);
  openMenu("Node actions");
  expect(items().map((htmlElement) => htmlElement.textContent?.trim())).toEqual(["Rename", "Delete"]);
  expect(items()[1].getAttribute("data-variant")).toBe("destructive");
});

test("an item's ariaLabel names the menu item, and the visible text stays the label", () => {
  show({
    overflow: [
      { label: "Open", ariaLabel: "Open (opens in a new tab)", onselect() {} },
      { label: "Rename", onselect() {} },
    ],
  });
  openMenu();
  expect(items()[0].getAttribute("aria-label")).toBe("Open (opens in a new tab)");
  expect(items()[0].textContent?.trim()).toBe("Open");
  expect(items()[1].hasAttribute("aria-label")).toBe(false);
});

test("the overflow label defaults to More actions", () => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  expect(menuButton()).not.toBeNull();
});

test("choosing an item calls onselect", () => {
  const onselect = vi.fn();
  show({ overflow: [{ label: "Rename", onselect }] });
  openMenu();
  click(items()[0]);
  expect(onselect).toHaveBeenCalledOnce();
});

test("a disabled item does not call onselect", () => {
  const onselect = vi.fn();
  show({ overflow: [{ label: "Rename", onselect, disabled: true }] });
  openMenu();
  expect(items()[0].hasAttribute("data-disabled")).toBe(true);
  click(items()[0]);
  expect(onselect).not.toHaveBeenCalled();
});

test("Escape closes the menu", async () => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  openMenu();
  expect(items()).toHaveLength(1);
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await vi.waitFor(() => {
    flushSync();
    expect(items()).toHaveLength(0);
  });
});

test.each(["Enter", "ArrowDown"])("the menu opens with %s on the trigger", async (key) => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  const button = menuButton()!;
  button.focus();
  button.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    flushSync();
    expect(items()).toHaveLength(1);
  });
});

test("after Escape the focus returns to the trigger", async () => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  const button = menuButton()!;
  button.focus();
  button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(items()).toHaveLength(1));
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await vi.waitFor(() => {
    flushSync();
    expect(items()).toHaveLength(0);
    expect(document.activeElement).toBe(menuButton());
  });
});

test("the menu is not as narrow as the trigger", () => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  openMenu();
  const htmlElement = helper('[data-slot="dropdown-menu-content"]')!;
  expect(htmlElement.className).toContain("min-w-40");
  expect(htmlElement.className).toContain("w-auto");
  expect(htmlElement.className).not.toContain("w-(--bits-dropdown-menu-anchor-width)");
});

test("titleAside renders outside the heading", () => {
  show({ slots: ["titleAside"] });
  expect(helper('[data-testid="aside"]')?.textContent).toBe("hub");
  expect(helper("h3")!.textContent).not.toContain("hub");
  expect(helper("h3")!.contains(helper('[data-testid="aside"]'))).toBe(false);
});

test("titleEditor replaces the heading", () => {
  show({ slots: ["titleEditor"] });
  expect(helper("h3")).toBeNull();
  expect(helper('[data-testid="editor"]')).not.toBeNull();
});

test("a form inside titleEditor is not inside an h3", () => {
  show({ slots: ["titleEditor", "titleAside"] });
  expect(helper('[data-testid="editor"]')!.closest("h3")).toBeNull();
  expect(helper('[data-testid="aside"]')).not.toBeNull();
});

test("selected adds a ring, not a border, and pending adds the dim class", () => {
  const cards = () => [...document.querySelectorAll('[data-slot="entity-card"]')] as HTMLElement[];
  show();
  show({ selected: true });
  show({ pending: "stopping" });
  show({ pending: "starting" });
  const [plain, sel, pend, starting] = cards();
  expect(plain.className).not.toContain("ring-primary");
  expect(plain.className).not.toContain("opacity-60");
  expect(sel.className).toContain("ring-primary");
  expect(sel.className).not.toContain("border-primary");
  expect(pend.className).toContain("opacity-60");
  expect(pend.className).not.toContain("border-dashed");
  expect(starting.className).toContain("opacity-60");
  expect(starting.className).toContain("border-dashed");
});

test("the footer renders after the action strip, and draws nothing when absent", () => {
  show({ slots: ["actions", "footer"] });
  const htmlElement = helper('[data-testid="footer"]')!;
  expect(htmlElement).not.toBeNull();
  expect(strip()!.compareDocumentPosition(htmlElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(strip()!.contains(htmlElement)).toBe(false);
  expect(htmlElement.closest('[data-slot="card-content"]')).not.toBeNull();
  document.body.innerHTML = "";
  show({ slots: ["actions"] });
  expect(helper('[data-testid="footer"]')).toBeNull();
  const content = helper('[data-slot="card-content"]')!;
  expect(content.lastElementChild).toBe(strip());
});

test("an overflow item is at least 44 px high", () => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  openMenu();
  expect(items()[0].className).toContain("min-h-11");
});

test("an overflow item with a Tabler icon draws the svg inside the menu item", () => {
  show({ overflow: [{ label: "Stop", icon: Stop, onselect() {} }] });
  openMenu();
  expect(items()[0].querySelector("svg")).not.toBeNull();
});

test("with href the title is a link to it", () => {
  show({ href: "/x" });
  const link = helper("h3 a[href='/x']");
  expect(link).not.toBeNull();
  expect(link!.textContent).toBe("Card name");
  expect(link!.className).toContain("after:absolute");
  expect(link!.className).toContain("after:inset-0");
});

test("without href the title is a plain heading", () => {
  show({ slots: ["actions", "actionsEnd", "status"] });
  expect(document.querySelector("a")).toBeNull();
  expect(helper("h3")!.textContent).toBe("Card name");
});

test("the root is the positioned ancestor of the overlay", () => {
  show({ href: "/x" });
  expect(helper('[data-slot="entity-card"]')!.className).toMatch(/(^|\s)relative(\s|$)/);
  document.body.innerHTML = "";
  show();
  expect(helper('[data-slot="entity-card"]')!.className).not.toMatch(/(^|\s)relative(\s|$)/);
});

test("a disabled strip button stays above the overlay", () => {
  show({ href: "/x", slots: ["actionsEnd", "status"] });
  const htmlElement = strip()!;
  expect(htmlElement.className).toMatch(/(^|\s)relative(\s|$)/);
  expect(htmlElement.className).toContain("z-10");
  expect(htmlElement.className).toContain("[&_button:disabled]:pointer-events-auto");
  expect(htmlElement.className).toContain("pointer-events-none");
  expect(htmlElement.className).toContain("*:pointer-events-auto");
  expect(helper('[data-testid="status"]')!.parentElement!.className).toContain("pointer-events-none");
});

test("the strip buttons are not inside the link", () => {
  show({ href: "/x", slots: ["actions", "actionsEnd"], overflow: [{ label: "Rename", onselect() {} }] });
  const buttons = [...strip()!.querySelectorAll("button")];
  expect(buttons).toHaveLength(3);
  for (const button of buttons) expect(button.closest("a")).toBeNull();
});

test("without href the strip and status carry no overlay classes", () => {
  show({ slots: ["actions", "status"] });
  expect(strip()!.className).not.toContain("z-10");
  expect(strip()!.className).not.toContain("pointer-events");
  expect(helper('[data-testid="status"]')!.parentElement!.className).not.toContain("pointer-events");
});

test("the card fills its grid cell and keeps the strip at the bottom", () => {
  show({ slots: ["actions"] });
  expect(helper('[data-slot="entity-card"]')!.classList).toContain("h-full");
  expect(strip()!.classList).toContain("mt-auto");
});

test("the overflow button has a tooltip equal to its label", () => {
  show({ overflow: [{ label: "Rename", onselect() {} }] });
  const element = menuButton()!;
  expect(element.getAttribute("title")).toBe(element.getAttribute("aria-label"));
});
