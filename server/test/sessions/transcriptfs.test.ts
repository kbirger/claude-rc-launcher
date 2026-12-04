import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTranscriptFs } from "../../src/sessions/transcriptfs";
import { rejection } from "../support";

const MAX_LINE = 1024 * 1024;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "transcriptfs-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

let count = 0;

/** The lines that the default file system reads from a file with this content. */
async function linesOf(content: string | Buffer): Promise<string[]> {
  const path = join(dir, `file-${count++}.jsonl`);
  await writeFile(path, content);
  const out: string[] = [];
  for await (const line of defaultTranscriptFs.lines(path)) out.push(line);
  return out;
}

describe("defaultTranscriptFs.lines", () => {
  test("lines come in order, and a final line without a newline is kept", async () => {
    expect(await linesOf("one\ntwo\nthree")).toEqual(["one", "two", "three"]);
  });

  test("a final newline gives no extra empty line", async () => {
    expect(await linesOf("one\ntwo\n")).toEqual(["one", "two"]);
  });

  test("empty lines in the middle stay, and a file of newlines gives one empty line for each", async () => {
    expect(await linesOf("one\n\ntwo")).toEqual(["one", "", "two"]);
    expect(await linesOf("\n\n")).toEqual(["", ""]);
  });

  test("an empty file gives no line", async () => {
    expect(await linesOf("")).toEqual([]);
  });

  test("a carriage return stays in the line", async () => {
    expect(await linesOf("one\r\ntwo\r\n")).toEqual(["one\r", "two\r"]);
  });

  test("a line of exactly 1 MB is kept, and a line of one more byte is dropped without hiding its neighbours", async () => {
    const exact = "a".repeat(MAX_LINE);
    expect(await linesOf(`first\n${exact}\nlast\n`)).toEqual(["first", exact, "last"]);
    const dropped = await linesOf(`first\n${exact}b\nlast\n`);
    expect(dropped).toEqual(["first", "last"]);
  });

  test("a line over 1 MB at the end of the file, with or without a newline, is dropped", async () => {
    const big = "a".repeat(MAX_LINE + 10);
    expect(await linesOf(`first\n${big}`)).toEqual(["first"]);
    expect(await linesOf(`first\n${big}\n`)).toEqual(["first"]);
  });

  test("several long lines in a row are all dropped and the short ones around them are kept", async () => {
    const big = "x".repeat(MAX_LINE + 1);
    expect(await linesOf(`a\n${big}\nb\n${big}\n${big}\nc`)).toEqual(["a", "b", "c"]);
  });

  test("a line that crosses the read chunks is kept whole, also with multi-byte characters", async () => {
    const text = "é€😀".repeat(40_000);
    expect(await linesOf(`${text}\nshort\n${text}`)).toEqual([text, "short", text]);
  });

  test("a file that is not there rejects", async () => {
    const reading = async () => {
      for await (const line of defaultTranscriptFs.lines(join(dir, "nope.jsonl"))) expect(line).toBeUndefined();
    };

    await rejection(reading());
  });
});
