import { describe, expect, test } from "bun:test";
import { chooseName, nameInfoOf, newNameCache, transcriptBridgeId } from "../../src/sessions/names";
import type { Found } from "../../src/sessions/scan";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";

// The order of the sources of a session name, in one place: a name that someone set (live), then the first transcript
// of a chain, then this transcript, then a default live name (the last resort).
describe("chooseName", () => {
  test("a live name that someone set wins over everything", () => {
    expect(chooseName({ live: "set", chain: "chain", transcript: "title" })).toBe("set");
  });

  test("a default live name loses to the chain name", () => {
    expect(chooseName({ live: "proj-91", liveIsDefault: true, chain: "chain", transcript: "title" })).toBe("chain");
  });

  test("the chain name beats the transcript name", () => {
    expect(chooseName({ chain: "chain", transcript: "title" })).toBe("chain");
  });

  test("the transcript name is used when there is no live name and no chain", () => {
    expect(chooseName({ transcript: "title" })).toBe("title");
    expect(chooseName({ live: "proj-91", liveIsDefault: true, transcript: "title" })).toBe("title");
  });

  test("a default live name is the last resort", () => {
    expect(chooseName({ live: "proj-91", liveIsDefault: true })).toBe("proj-91");
  });

  test("with no source there is no name", () => {
    expect(chooseName({})).toBeUndefined();
  });
});

const FILE = "/h/.claude/projects/-w/a.jsonl";
const found: Found = { id: "a", file: FILE, mtimeMs: 1, size: 10, root: "/w", worktree: false };
const bridge = (id: string) => JSON.stringify({ type: "bridge-session", sessionId: "a", bridgeSessionId: id });
const prompt = JSON.stringify({ type: "user", message: { content: "hello" } });

function fs(head: string[], tail: string[], calls = { lines: 0, tail: 0 }): TranscriptFs {
  return {
    readdir: () => Promise.resolve([]),
    stat: () => Promise.resolve({ mtimeMs: 1, size: 10 }),
    lines() {
      calls.lines++;
      return (async function* () {
        await Promise.resolve();
        for (const line of head) yield line;
      })();
    },
    tail() {
      calls.tail++;
      return Promise.resolve(tail);
    },
  };
}

describe("transcriptBridgeId", () => {
  test("transcriptBridgeId finds a bridge-session row in the head", async () => {
    const transcript = fs([bridge("cse_head"), prompt], []);
    expect(await transcriptBridgeId(transcript, found, newNameCache())).toBe("cse_head");
  });

  test("transcriptBridgeId finds a bridge-session row in the tail, and the tail wins", async () => {
    expect(await transcriptBridgeId(fs([prompt], [bridge("cse_tail")]), found, newNameCache())).toBe("cse_tail");
    expect(
      await transcriptBridgeId(
        fs([bridge("cse_head"), prompt], [bridge("cse_one"), bridge("cse_two")]),
        found,
        newNameCache(),
      ),
    ).toBe("cse_two");
  });

  test("transcriptBridgeId gives nothing without a row or with a bad id", async () => {
    expect(await transcriptBridgeId(fs([prompt], []), found, newNameCache())).toBeUndefined();
    expect(await transcriptBridgeId(fs([prompt], [bridge("")]), found, newNameCache())).toBeUndefined();
    expect(await transcriptBridgeId(fs([prompt], [bridge("x".repeat(257))]), found, newNameCache())).toBeUndefined();
  });

  test("transcriptBridgeId reads the transcript once", async () => {
    const calls = { lines: 0, tail: 0 };
    const transcript = fs([prompt], [bridge("cse_tail")], calls);
    const cache = newNameCache();
    expect(await transcriptBridgeId(transcript, found, cache)).toBe("cse_tail");
    expect(await transcriptBridgeId(transcript, found, cache)).toBe("cse_tail");
    expect((await nameInfoOf(transcript, found, cache))?.name).toBe("hello");
    expect(calls).toEqual({ lines: 1, tail: 1 });
  });
});
