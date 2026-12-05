import { describe, expect, test } from "bun:test";
import { newNameCache, nameInfoOf, transcriptBranch, transcriptBridgeId } from "../../src/sessions/names";
import type { Found } from "../../src/sessions/scan";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";
import { asyncItems, asyncItemsThenFail } from "../support";

const found: Found = { id: "id", file: "/f.jsonl", mtimeMs: 1, size: 1, root: "/w", worktree: false };
const rec = (entry: object) => JSON.stringify(entry);
const prompt = (text: string) => rec({ type: "user", message: { content: text } });
const custom = (title: string) => rec({ type: "custom-title", customTitle: title });
const bridge = (id: string) => rec({ type: "bridge-session", bridgeSessionId: id });

interface Reads {
  head: string[];
  headError?: Error;
  tail?: string[] | Error;
}

function fsOf(reads: Reads): TranscriptFs {
  return {
    readdir: () => Promise.resolve([]),
    stat: () => Promise.resolve({ mtimeMs: 1 }),
    lines: () => (reads.headError ? asyncItemsThenFail(reads.head, reads.headError) : asyncItems(reads.head)),
    tail: () => (reads.tail instanceof Error ? Promise.reject(reads.tail) : Promise.resolve(reads.tail ?? reads.head)),
  };
}

const infoOf = (reads: Reads) => nameInfoOf(fsOf(reads), found, newNameCache());

describe("a name read from the head and the tail", () => {
  test("a head read that fails half way keeps the title found before the failure", async () => {
    const reads = { head: [custom("Found early")], headError: new Error("EIO"), tail: [] };
    expect(await infoOf(reads)).toEqual({ name: "Found early", source: "custom" });
  });

  test("a tail read that fails keeps what the head gave", async () => {
    const reads = { head: [prompt("hello there")], tail: new Error("EIO") };
    expect(await infoOf(reads)).toEqual({ name: "hello there", source: "prompt" });
  });

  test("a head that cannot be read and a tail that cannot be read give no name", async () => {
    const reads = { head: [], headError: new Error("EIO"), tail: new Error("EIO") };
    expect(await infoOf(reads)).toBeUndefined();
  });

  test("the first prompt stops the head read, so a title after it is only found in the tail", async () => {
    const lines = [prompt("first"), custom("after the prompt")];
    expect(await infoOf({ head: lines, tail: [] })).toEqual({ name: "first", source: "prompt" });
    expect(await infoOf({ head: lines, tail: lines })).toEqual({ name: "after the prompt", source: "custom" });
  });

  test("a tail title beats a head title of the same kind, and a head title beats a tail title of a lower kind", async () => {
    expect(await infoOf({ head: [custom("head")], tail: [custom("tail")] })).toEqual({
      name: "tail",
      source: "custom",
    });
    const ai = rec({ type: "ai-title", aiTitle: "tail ai" });
    expect(await infoOf({ head: [custom("head")], tail: [ai] })).toEqual({ name: "head", source: "custom" });
  });

  test("the last title of a kind wins within the tail", async () => {
    expect(await infoOf({ head: [], tail: [custom("one"), custom("two")] })).toEqual({ name: "two", source: "custom" });
  });
});

describe("the bridge id and the branch of a transcript", () => {
  const bridgeOf = (reads: Reads) => transcriptBridgeId(fsOf(reads), found, newNameCache());
  const branchOf = (reads: Reads) => transcriptBranch(fsOf(reads), found, newNameCache());

  test("the tail bridge id wins over the head one, and the last one in a window wins", async () => {
    expect(await bridgeOf({ head: [bridge("head_1")], tail: [bridge("tail_1")] })).toBe("tail_1");
    expect(await bridgeOf({ head: [bridge("head_1"), bridge("head_2")], tail: [] })).toBe("head_2");
    expect(await bridgeOf({ head: [bridge("head_1")], tail: [] })).toBe("head_1");
  });

  test("a bridge id that is empty, not a string or over 256 characters is ignored", async () => {
    expect(await bridgeOf({ head: [bridge("")], tail: [bridge("x".repeat(257))] })).toBeUndefined();
    expect(await bridgeOf({ head: [rec({ type: "bridge-session", bridgeSessionId: 5 })], tail: [] })).toBeUndefined();
    expect(await bridgeOf({ head: [], tail: [bridge("x".repeat(256))] })).toBe("x".repeat(256));
  });

  test("the branch is the last gitBranch of the tail, and none when the tail has none", async () => {
    const withBranch = (branch: unknown) => rec({ type: "assistant", gitBranch: branch });
    expect(await branchOf({ head: [], tail: [withBranch("one"), withBranch("two")] })).toBe("two");
    expect(await branchOf({ head: [withBranch("head")], tail: [prompt("x")] })).toBeUndefined();
    expect(await branchOf({ head: [], tail: [withBranch("one"), withBranch("")] })).toBe("one");
    expect(await branchOf({ head: [], tail: [withBranch("x".repeat(257))] })).toBeUndefined();
  });
});
