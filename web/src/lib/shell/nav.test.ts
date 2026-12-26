import { expect, test } from "vitest";
import { isActive, navItems, type NavLink } from "./nav";

const shape = (admin: boolean) =>
  navItems(admin).map((entry) =>
    "children" in entry ? [entry.label, entry.children.map((child) => child.label)] : entry.label,
  );

test("a non-admin has Settings with Appearance and Notifications", () => {
  expect(shape(false)).toEqual([
    "Sessions",
    "Instances",
    "Nodes",
    "Updates",
    ["Settings", ["Appearance", "Notifications"]],
  ]);
});

test("an admin has the four settings views", () => {
  expect(shape(true)).toEqual([
    "Sessions",
    "Instances",
    "Nodes",
    "Updates",
    "Access requests",
    ["Settings", ["Appearance", "Notifications", "SSH access", "Sudo devices", "Phone app"]],
  ]);
});

test("Updates is active on /updates and /history, and not on /nodes", () => {
  const updates = navItems(false)
    .filter((item): item is NavLink => !("children" in item))
    .find((item) => item.label === "Updates")!;
  expect(isActive(updates, "/updates")).toBe(true);
  expect(isActive(updates, "/history")).toBe(true);
  expect(isActive(updates, "/nodes")).toBe(false);
});

test("inside the app shell the phone page is This phone", () => {
  const labels = (inApp: boolean) =>
    navItems(true, inApp)
      .flatMap((entry) => ("children" in entry ? entry.children : [entry]))
      .map((link) => link.label);
  expect(labels(false)).toContain("Phone app");
  expect(labels(true)).toContain("This phone");
  expect(labels(true)).not.toContain("Phone app");
});
