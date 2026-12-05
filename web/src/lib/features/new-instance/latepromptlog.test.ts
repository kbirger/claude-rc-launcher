import { expect, test } from "vitest";
import { LatePromptLog } from "./latepromptlog";
import type { NewInitial } from "./trustprompt";

const prompt = (path: string): NewInitial => ({ path, trust: { path, user: "dev" } });

test("the prompt that the dialog opened with is not a new prompt", () => {
  const first = prompt("/a");
  expect(new LatePromptLog(first).accept(first)).toBe(false);
});

test("a different prompt is new, and the same one again is not", () => {
  const log = new LatePromptLog(prompt("/a"));
  const late = prompt("/b");
  expect(log.accept(late)).toBe(true);
  expect(log.accept(late)).toBe(false);
});

test("a prompt that goes away is not new, and the next one is", () => {
  const log = new LatePromptLog(prompt("/a"));
  expect(log.accept(undefined)).toBe(false);
  expect(log.accept(prompt("/b"))).toBe(true);
});

test("a prompt that comes after the clone view opened is noticed", () => {
  const log = new LatePromptLog(undefined);
  log.markCloneOpen();
  expect(log.cameDuringClone).toBe(false);
  log.accept(prompt("/b"));
  expect(log.cameDuringClone).toBe(true);
});

test("a prompt from before the clone view opened is not noticed", () => {
  const log = new LatePromptLog(undefined);
  log.accept(prompt("/b"));
  log.markCloneOpen();
  expect(log.cameDuringClone).toBe(false);
});

test("the log tells whether the folder of a clone is loading", () => {
  const log = new LatePromptLog(undefined);
  expect(log.loadingCloned).toBe(false);
  log.loadingCloned = true;
  expect(log.loadingCloned).toBe(true);
});
