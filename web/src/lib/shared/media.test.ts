import { afterEach, expect, test, vi } from "vitest";
import { inRoot } from "../../../test/effect-root.svelte";
import { mediaQuery } from "./media.svelte";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("without matchMedia the query is false", () => {
  vi.stubGlobal("matchMedia", undefined);
  const { value, dispose } = inRoot(() => mediaQuery("min-width: 640px"));
  expect(value.current).toBe(false);
  dispose();
});
