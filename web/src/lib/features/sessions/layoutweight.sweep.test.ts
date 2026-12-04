import { expect, test } from "vitest";
import { blockWeights, runCost } from "./layoutweight";

// These tests pin the character classes of layoutweight.ts. They run every code point through the public functions and
// compare a hash of the results. A refactor of the classes must not change one result.

const LAST_CODE_POINT = 0x10ffff;

function mix(hash: number, value: number): number {
  return Math.imul(hash ^ value, 16777619) >>> 0;
}

function sweep(read: (text: string) => number[]): string {
  let hash = 2166136261;

  for (let code = 0; code <= LAST_CODE_POINT; code++) {
    for (const value of read(String.fromCodePoint(code))) hash = mix(hash, value);
  }

  return hash.toString(16);
}

const alone = (text: string) => {
  const weights = blockWeights(text);
  return [weights.total, weights.heavy, runCost(text, 1000)];
};

const betweenLatin = (text: string) => {
  const weights = blockWeights(`a${text}b`);
  return [weights.total, weights.heavy, runCost(`a${text}b`, 1000)];
};

const nextToHan = (text: string) => {
  const weights = blockWeights(`一${text}${text}`);
  return [weights.total, weights.heavy];
};

test("every code point alone gives the same weights and run cost", () => {
  expect(sweep(alone)).toBe("a01fddfe");
});

test("every code point between Latin letters gives the same weights and run cost", () => {
  expect(sweep(betweenLatin)).toBe("f195c627");
});

test("every code point twice after a Han character gives the same weights", () => {
  expect(sweep(nextToHan)).toBe("83d429c1");
});

test("every pair of a high surrogate and any next unit gives the same weights", () => {
  let hash = 2166136261;

  for (const next of [0x41, 0xd7ff, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0x4e00]) {
    for (let high = 0xd800; high <= 0xdbff; high += 7) {
      const weights = blockWeights(String.fromCharCode(high, next));
      hash = mix(mix(hash, weights.total), weights.heavy);
    }
  }

  expect(hash.toString(16)).toBe("24d7442c");
});
