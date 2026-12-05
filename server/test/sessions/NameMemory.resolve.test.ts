import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NameMemory } from "../../src/sessions/NameMemory";
import type { NameInfo } from "../../src/sessions/names";
import { rejection } from "../support";

const FIRST = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const SECOND = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const THIRD = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const ASKING = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const HOUR = 60 * 60 * 1000;

interface Stored {
  name: string;
  source: string;
  seen: number;
  file?: string;
}

interface Context {
  file: string;
  clock: { now: number };
  memory: () => NameMemory;
  stored: () => Promise<Record<string, Stored>>;
}

/** A memory with a file in a temporary folder and a clock that the test moves. */
async function withFile(body: (context: Context) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "namemem-"));

  try {
    const file = join(dir, "names.json");
    const clock = { now: 5 * HOUR };
    await body({
      file,
      clock,
      memory: () => new NameMemory(file, () => clock.now),
      stored: async () => JSON.parse(await readFile(file, "utf8")) as Record<string, Stored>,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const pick = (info: NameInfo | undefined) => info && { name: info.name, source: info.source };

describe("NameMemory.resolve picks the best name", () => {
  test("a candidate of the same trust replaces the remembered name, except a prompt", async () => {
    const memory = new NameMemory();
    await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "First ai", source: "ai" } });
    const second = await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Second ai", source: "ai" } });
    expect(pick(second)).toEqual({ name: "Second ai", source: "ai" });
    const live = await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Live name", source: "live" } });
    expect(pick(live)).toEqual({ name: "Live name", source: "live" });
    const custom = await memory.resolve({
      id: FIRST,
      chain: [FIRST],
      candidate: { name: "Custom name", source: "custom" },
    });
    expect(pick(custom)).toEqual({ name: "Custom name", source: "custom" });
  });

  test("a candidate of a lower trust never replaces a remembered name", async () => {
    const memory = new NameMemory();
    await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Agent name", source: "agent" } });

    for (const source of ["prompt", "default"] as const) {
      const out = await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Lower", source } });
      expect(pick(out)).toEqual({ name: "Agent name", source: "agent" });
    }
  });

  test("with a remembered name and no candidate, the remembered name comes back", async () => {
    const memory = new NameMemory();
    await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Kept", source: "ai" } });
    expect(pick(await memory.resolve({ id: FIRST, chain: [FIRST] }))).toEqual({ name: "Kept", source: "ai" });
  });

  test("nothing remembered and no candidate gives undefined", async () => {
    expect(await new NameMemory().resolve({ id: FIRST, chain: [FIRST] })).toBeUndefined();
  });

  test("the best trust of the chain wins, and an earlier member wins at equal trust", async () => {
    const memory = new NameMemory();
    await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "From first", source: "ai" } });
    await memory.resolve({ id: SECOND, chain: [SECOND], candidate: { name: "From second", source: "ai" } });
    await memory.resolve({ id: THIRD, chain: [THIRD], candidate: { name: "From third", source: "custom" } });
    const ask = async (chain: string[]) => pick(await memory.resolve({ id: ASKING, chain }));
    expect(await ask([FIRST, SECOND])).toEqual({ name: "From first", source: "ai" });
    expect(await ask([SECOND, FIRST])).toEqual({ name: "From second", source: "ai" });
    expect(await ask([FIRST, SECOND, THIRD])).toEqual({ name: "From third", source: "custom" });
  });

  test("a candidate beats the chain at a higher or an equal non-prompt trust, and loses at a lower one", async () => {
    const memory = new NameMemory();
    await memory.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Remembered", source: "ai" } });
    const equal = await memory.resolve({
      id: SECOND,
      chain: [FIRST, SECOND],
      candidate: { name: "Equal ai", source: "ai" },
    });
    expect(pick(equal)).toEqual({ name: "Equal ai", source: "ai" });
    const higher = await memory.resolve({
      id: THIRD,
      chain: [FIRST, THIRD],
      candidate: { name: "Higher", source: "custom" },
    });
    expect(pick(higher)).toEqual({ name: "Higher", source: "custom" });
    const lower = await memory.resolve({
      id: ASKING,
      chain: [FIRST, ASKING],
      candidate: { name: "Lower", source: "agent" },
    });
    expect(pick(lower)).toEqual({ name: "Remembered", source: "ai" });
  });

  test("a prompt candidate beats nothing but not an equal prompt that is remembered", async () => {
    const memory = new NameMemory();
    const first = await memory.resolve({
      id: FIRST,
      chain: [FIRST],
      candidate: { name: "Prompt one", source: "prompt" },
    });
    expect(pick(first)).toEqual({ name: "Prompt one", source: "prompt" });
    const second = await memory.resolve({
      id: FIRST,
      chain: [FIRST],
      candidate: { name: "Prompt two", source: "prompt" },
    });
    expect(pick(second)).toEqual({ name: "Prompt one", source: "prompt" });
  });

  test("a candidate name is tidied and cut, and an empty one counts as none", async () => {
    const memory = new NameMemory();
    const tidy = await memory.resolve({
      id: FIRST,
      chain: [FIRST],
      candidate: { name: "  spaced ​ out  ", source: "custom" },
    });
    expect(tidy?.name).toBe("spaced out");
    const cut = await memory.resolve({
      id: SECOND,
      chain: [SECOND],
      candidate: { name: "x".repeat(300), source: "ai" },
    });
    expect(cut?.name).toBe("x".repeat(80) + "...");
    const empty = await memory.resolve({ id: THIRD, chain: [THIRD], candidate: { name: " ​ ", source: "ai" } });
    expect(empty).toBeUndefined();
  });

  test("a default name is shown, never remembered, and does not replace a remembered one", async () => {
    await withFile(async ({ memory, stored }) => {
      const store = memory();
      const shown = await store.resolve({
        id: FIRST,
        chain: [FIRST],
        candidate: { name: "proj-1", source: "default" },
      });
      expect(pick(shown)).toEqual({ name: "proj-1", source: "default" });
      await store.resolve({ id: SECOND, chain: [SECOND], candidate: { name: "Real", source: "ai" } });
      expect(Object.keys(await stored())).toEqual([SECOND]);
    });
  });

  test("an id that is not a session id is answered but never remembered", async () => {
    await withFile(async ({ memory, file }) => {
      const store = memory();
      const out = await store.resolve({
        id: "not-an-id",
        chain: ["not-an-id"],
        candidate: { name: "Name", source: "ai" },
      });
      expect(out?.name).toBe("Name");
      await rejection(readFile(file, "utf8"));
    });
  });
});

describe("NameMemory.resolve keeps the file", () => {
  test("a changed name, source or transcript file is written, an unchanged one is not", async () => {
    await withFile(async ({ memory, file, stored, clock }) => {
      const store = memory();
      const ask = (name: string, source: "ai" | "custom", transcript?: string) =>
        store.resolve({
          id: FIRST,
          chain: [FIRST],
          candidate: { name, source },
          ...(transcript ? { file: transcript } : {}),
        });
      await ask("One", "ai", "/t/a.jsonl");
      expect((await stored())[FIRST]).toMatchObject({ name: "One", source: "ai", file: "/t/a.jsonl", seen: clock.now });
      await writeFile(file, "marker");
      clock.now += 1;
      await ask("One", "ai", "/t/a.jsonl");
      expect(await readFile(file, "utf8")).toBe("marker");
      await ask("Two", "ai", "/t/a.jsonl");
      expect((await stored())[FIRST]).toMatchObject({ name: "Two", file: "/t/a.jsonl" });
      await ask("Two", "custom", "/t/a.jsonl");
      expect((await stored())[FIRST]).toMatchObject({ source: "custom" });
      await ask("Two", "custom", "/t/b.jsonl");
      expect((await stored())[FIRST]).toMatchObject({ file: "/t/b.jsonl" });
    });
  });

  test("a transcript file over 1024 characters is not stored, and the old one stays", async () => {
    await withFile(async ({ memory, stored }) => {
      const store = memory();
      const long = "/" + "f".repeat(1100);
      await store.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "N", source: "ai" }, file: "/t/a.jsonl" });
      await store.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "N2", source: "ai" }, file: long });
      expect((await stored())[FIRST]).toMatchObject({ name: "N2", file: "/t/a.jsonl" });
      await store.resolve({ id: SECOND, chain: [SECOND], candidate: { name: "M", source: "ai" }, file: long });
      expect((await stored())[SECOND].file).toBeUndefined();
    });
  });

  test("seen is written again only when a session was idle for an hour, but it moves in memory at every call", async () => {
    await withFile(async ({ memory, stored, clock }) => {
      const store = memory();
      const start = clock.now;
      await store.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "First name", source: "ai" } });
      await store.resolve({ id: SECOND, chain: [SECOND], candidate: { name: "Second name", source: "ai" } });
      clock.now = start + HOUR - 1;
      await store.resolve({ id: SECOND, chain: [SECOND, FIRST] });
      expect((await stored())[FIRST].seen).toBe(start);
      clock.now = start + 2 * HOUR - 2;
      await store.resolve({ id: SECOND, chain: [SECOND, FIRST] });
      expect((await stored())[FIRST].seen).toBe(start);
      clock.now = start + 3 * HOUR;
      await store.resolve({ id: SECOND, chain: [SECOND, FIRST] });
      const data = await stored();
      expect([data[FIRST].seen, data[SECOND].seen]).toEqual([start + 3 * HOUR, start + 3 * HOUR]);
    });
  });

  test("a name that was taken from an older member is remembered for the new session too", async () => {
    await withFile(async ({ memory, stored }) => {
      const store = memory();
      await store.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Old name", source: "ai" } });
      await store.resolve({ id: SECOND, chain: [FIRST, SECOND], file: "/t/b.jsonl" });
      expect((await stored())[SECOND]).toMatchObject({ name: "Old name", source: "ai", file: "/t/b.jsonl" });
    });
  });

  test("a file that cannot be written leaves the memory working", async () => {
    await withFile(async ({ file }) => {
      await writeFile(file, "a plain file");
      const blocked = new NameMemory(join(file, "inside", "names.json"));
      const out = await blocked.resolve({ id: FIRST, chain: [FIRST], candidate: { name: "Still here", source: "ai" } });
      expect(out?.name).toBe("Still here");
      expect((await blocked.resolve({ id: FIRST, chain: [FIRST] }))?.name).toBe("Still here");
    });
  });

  test("several calls at once all end up in the file", async () => {
    await withFile(async ({ memory, stored }) => {
      const store = memory();
      await Promise.all(
        [FIRST, SECOND, THIRD].map((id, index) =>
          store.resolve({ id, chain: [id], candidate: { name: `Name ${index}`, source: "ai" } }),
        ),
      );
      expect(Object.keys(await stored()).sort()).toEqual([FIRST, SECOND, THIRD]);
    });
  });
});

describe("NameMemory loads its file", () => {
  /** The name that a memory gives for FIRST after it loaded `content` as its file. */
  async function loadedName(content: unknown): Promise<{ name: string; source: string } | undefined> {
    let loaded: { name: string; source: string } | undefined;

    await withFile(async ({ file, memory }) => {
      await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
      loaded = pick(await memory().resolve({ id: FIRST, chain: [FIRST] }));
    });

    return loaded;
  }

  test("a good entry is loaded", async () => {
    expect(await loadedName({ [FIRST]: { name: " Good  name ", source: "custom", seen: 1 } })).toEqual({
      name: "Good name",
      source: "custom",
    });
  });

  test("a file that is not an object, or an entry that is not valid, gives nothing", async () => {
    for (const content of [
      "[1]",
      "null",
      "7",
      { [FIRST]: "text" },
      { [FIRST]: { name: 5, source: "ai", seen: 1 } },
      { [FIRST]: { name: "x", source: "default", seen: 1 } },
      { [FIRST]: { name: "x", source: "nope", seen: 1 } },
      { [FIRST]: { name: "x", source: "ai" } },
      { [FIRST]: { name: "x", source: "ai", seen: "1" } },
      { [FIRST]: { name: "x", source: "ai", seen: null } },
      { "not-an-id": { name: "x", source: "ai", seen: 1 } },
      { [FIRST]: { name: " ​ ", source: "ai", seen: 1 } },
    ]) {
      expect(await loadedName(content)).toBeUndefined();
    }
  });

  test("a name over 200 characters is cut, and a file name over 1024 characters is dropped", async () => {
    await withFile(async ({ file, memory, stored, clock }) => {
      await writeFile(
        file,
        JSON.stringify({ [FIRST]: { name: "y".repeat(500), source: "ai", seen: 1, file: "/" + "f".repeat(1100) } }),
      );
      const store = memory();
      const out = await store.resolve({ id: FIRST, chain: [FIRST] });
      expect(out?.name).toBe("y".repeat(80) + "...");
      clock.now = 1 + HOUR;
      await store.resolve({ id: FIRST, chain: [FIRST] });
      expect((await stored())[FIRST].file).toBeUndefined();
    });
  });
});
