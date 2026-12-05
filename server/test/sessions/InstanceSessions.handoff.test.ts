import { describe, expect, test } from "bun:test";
import { newNameCache } from "../../src/sessions/names";
import { SessionCatalog } from "../../src/sessions/SessionCatalog";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";
import { asyncItems, defined } from "../support";

const OLD = "cd45ba46-6b97-4789-bb6f-f5c1da4826d7";
const NEW = "a28bee23-e8ec-48b2-8311-ad08d1cacb1d";
const DIR = "/h/.claude/projects/-work-proj";

const rec = (entry: object) => JSON.stringify(entry);
const user = rec({ type: "user", cwd: "/work/proj", timestamp: "2026-01-01T00:00:00.000Z" });
const handoff = rec({ type: "continued-in", sessionId: OLD, continuedInSessionId: NEW });

function folder(old: string[], successor = true) {
  const files: Record<string, { lines: string[]; mtimeMs: number }> = {
    [`${DIR}/${OLD}.jsonl`]: { lines: old, mtimeMs: 1000 },
  };
  if (successor) files[`${DIR}/${NEW}.jsonl`] = { lines: [user], mtimeMs: 2000 };
  const fs: TranscriptFs = {
    readdir: () => Promise.resolve(Object.keys(files).map((file) => file.slice(DIR.length + 1))),
    stat: (path) =>
      path in files ? Promise.resolve({ mtimeMs: defined(files[path]).mtimeMs }) : Promise.reject(new Error("ENOENT")),
    lines: (path) => asyncItems(defined(files[path]).lines),
    tail: (path) => Promise.resolve(defined(files[path]).lines),
  };
  const catalog = new SessionCatalog({
    fs,
    names: newNameCache(),
    live: () => Promise.resolve(new Map()),
    jobs: () => Promise.resolve(new Map()),
  });
  const sessions = catalog.instance({ home: "/h", path: "/work/proj" });
  return { files, list: () => sessions.list() };
}

const list = (old: string[], successor = true) => folder(old, successor).list();

describe("a session that moved to the background", () => {
  test("is one row: the new session, with the old one as earlier", async () => {
    const rows = await list([user, handoff, rec({ type: "last-prompt" })]);
    expect(rows.map((row) => row.id)).toEqual([NEW]);
    expect(rows[0]?.earlier).toEqual([OLD]);
  });

  test("stays two rows when the old session got messages after the move", async () => {
    for (const type of ["user", "assistant"]) {
      expect(await list([user, handoff, rec({ type })])).toHaveLength(2);
    }
  });

  test("splits again when someone uses the old session after it was joined", async () => {
    const project = folder([user, handoff]);
    expect(await project.list()).toHaveLength(1);
    project.files[`${DIR}/${OLD}.jsonl`] = { lines: [user, handoff, rec({ type: "user" })], mtimeMs: 3000 };
    expect((await project.list()).map((row) => row.id)).toEqual([OLD, NEW]);
  });

  test("keeps the old row when the new transcript is not in the folder", async () => {
    expect((await list([user, handoff], false)).map((row) => row.id)).toEqual([OLD]);
  });
});
