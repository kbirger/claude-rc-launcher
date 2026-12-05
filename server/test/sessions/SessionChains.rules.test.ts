import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionChains } from "../../src/sessions/SessionChains";
import { rejection } from "../support";

const FIRST = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const SECOND = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const id = (value: number) => `00000000-0000-0000-0000-${String(value).padStart(12, "0")}`;

async function withFile(body: (file: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "chains-rules-"));

  try {
    await body(join(dir, "chains.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("SessionChains.observe", () => {
  test("a bridge keeps its 100 newest ids, and the oldest goes first", async () => {
    const chains = new SessionChains();
    for (let index = 0; index < 102; index++) await chains.observe([["cse_1", id(index)]]);
    const chain = await chains.chainOf(id(101));
    expect(chain).toHaveLength(100);
    expect(chain[0]).toBe(id(2));
    expect(chain[99]).toBe(id(101));
    expect(await chains.chainOf(id(0))).toEqual([id(0)]);
  });

  test("a bridge id over 256 characters is ignored, and one of 256 is kept", async () => {
    const chains = new SessionChains();
    await chains.observe([["b".repeat(257), FIRST]]);
    expect(await chains.chainOf(FIRST)).toEqual([FIRST]);
    await chains.observe([
      ["b".repeat(256), FIRST],
      ["b".repeat(256), SECOND],
    ]);
    expect(await chains.chainOf(FIRST)).toEqual([FIRST, SECOND]);
  });

  test("a pair that is already known writes nothing", async () => {
    await withFile(async (file) => {
      const chains = new SessionChains(file);
      await chains.observe([["cse_1", FIRST]]);
      await writeFile(file, "marker");
      await chains.observe([["cse_1", FIRST]]);
      expect(await readFile(file, "utf8")).toBe("marker");
      await chains.observe([["cse_1", SECOND]]);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ cse_1: [FIRST, SECOND] });
    });
  });

  test("an empty list of pairs writes nothing", async () => {
    await withFile(async (file) => {
      await new SessionChains(file).observe([]);
      await rejection(readFile(file, "utf8"));
    });
  });
});

describe("SessionChains.chainOf", () => {
  test("a chain follows links over several steps, in the order of the store", async () => {
    const chains = new SessionChains();
    await chains.observe([
      ["cse_1", id(1)],
      ["cse_1", id(2)],
    ]);
    await chains.observe([
      ["cse_2", id(2)],
      ["cse_2", id(3)],
    ]);
    await chains.observe([
      ["cse_3", id(3)],
      ["cse_3", id(4)],
    ]);
    await chains.observe([["cse_9", id(9)]]);
    expect(await chains.chainOf(id(4))).toEqual([id(1), id(2), id(3), id(4)]);
    expect(await chains.chainOf(id(9))).toEqual([id(9)]);
  });

  test("an id in no bridge is a chain of its own", async () => {
    expect(await new SessionChains().chainOf(FIRST)).toEqual([FIRST]);
  });
});

describe("SessionChains loads its file", () => {
  const chainOfStored = async (content: unknown, session: string) => {
    let chain: string[] = [];

    await withFile(async (file) => {
      await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
      chain = await new SessionChains(file).chainOf(session);
    });

    return chain;
  };

  test("an entry keeps only the valid ids, the last 100 of them", async () => {
    const ids = Array.from({ length: 105 }, (_item, index) => id(index));
    const chain = await chainOfStored({ cse_1: ["../x", 5, ...ids] }, id(104));
    expect(chain).toHaveLength(100);
    expect(chain[0]).toBe(id(5));
  });

  test("an entry with no valid id, a long bridge key and a value that is not a list are dropped", async () => {
    const stored = { cse_1: ["../x"], ["k".repeat(257)]: [FIRST], cse_2: "text", cse_3: { ids: 1 }, cse_4: [SECOND] };
    expect(await chainOfStored(stored, FIRST)).toEqual([FIRST]);
    expect(await chainOfStored(stored, SECOND)).toEqual([SECOND]);
  });

  test("a file that is not an object gives nothing", async () => {
    for (const content of ["[1]", "null", "7", "{nope", '"text"']) {
      expect(await chainOfStored(content, FIRST)).toEqual([FIRST]);
    }
  });

  test("a file over 1 MB gives nothing", async () => {
    const big = JSON.stringify({ cse_1: [FIRST, SECOND], pad: "x".repeat(1024 * 1024) });
    expect(await chainOfStored(big, FIRST)).toEqual([FIRST]);
  });
});
