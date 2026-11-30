// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { readSidebarOpen, writeSidebarOpen } from "./sidebarstate";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

test("the sidebar starts open when nothing is stored", () => {
  expect(readSidebarOpen()).toBe(true);
});

test("a collapsed sidebar stays collapsed", () => {
  writeSidebarOpen(false);
  expect(localStorage.getItem("claude-rc-sidebar")).toBe("false");
  expect(readSidebarOpen()).toBe(false);

  writeSidebarOpen(true);
  expect(readSidebarOpen()).toBe(true);
});

test("a storage that throws on read means open", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(readSidebarOpen()).toBe(true);
});

test("a storage that throws on write is ignored", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(() => writeSidebarOpen(false)).not.toThrow();
});
