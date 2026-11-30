import { expect, test } from "vitest";
import { isActive, navItems } from "./nav";

const labels = (admin: boolean) => navItems(admin).map((item) => item.label);

test("the pages are in menu order", () => {
  expect(labels(false)).toEqual(["Sessions", "Instances", "Nodes", "Updates", "Appearance"]);
});

test("an admin also gets SSH access, last", () => {
  expect(labels(true)).toEqual(["Sessions", "Instances", "Nodes", "Updates", "Appearance", "SSH access"]);
});

test("Updates is active on /updates and /history, and not on /nodes", () => {
  const updates = navItems(false).find((item) => item.label === "Updates")!;
  expect(isActive(updates, "/updates")).toBe(true);
  expect(isActive(updates, "/history")).toBe(true);
  expect(isActive(updates, "/nodes")).toBe(false);
});
