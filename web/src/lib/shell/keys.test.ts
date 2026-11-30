// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { isFilterShortcut } from "./keys";

afterEach(() => {
  document.body.innerHTML = "";
});

const press = (over: Partial<Parameters<typeof isFilterShortcut>[0]> = {}) =>
  isFilterShortcut(
    { key: "/", ctrlKey: false, metaKey: false, altKey: false, target: document.body, ...over },
    document,
  );

test("the / key on the page is the shortcut", () => {
  expect(press()).toBe(true);
});

test("another key is not", () => {
  expect(press({ key: "a" })).toBe(false);
});

test("Ctrl, Meta or Alt turn it off", () => {
  expect(press({ ctrlKey: true })).toBe(false);
  expect(press({ metaKey: true })).toBe(false);
  expect(press({ altKey: true })).toBe(false);
});

test("a field that takes text turns it off", () => {
  for (const html of [
    "<input>",
    "<textarea></textarea>",
    "<select></select>",
    '<div contenteditable="true"></div>',
    '<div contenteditable="true"><span></span></div>',
  ]) {
    document.body.innerHTML = html;
    const target = document.body.querySelector("span") ?? document.body.firstElementChild!;
    expect(press({ target }), html).toBe(false);
  }
});

test("an open dialog turns it off", () => {
  for (const role of ["dialog", "alertdialog"]) {
    document.body.innerHTML = `<div role="${role}"></div>`;
    expect(press(), role).toBe(false);
  }
});
