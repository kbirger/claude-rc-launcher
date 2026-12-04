import { expect, test } from "vitest";
import { formatMemory } from "./memory";

test("memory below 1 GiB is in MB, from 1 GiB in GB", () => {
  expect(formatMemory(314572800)).toBe("300 MB");
  expect(formatMemory(1288490189)).toBe("1.2 GB");
  expect(formatMemory(1024 ** 3)).toBe("1.0 GB");
});
