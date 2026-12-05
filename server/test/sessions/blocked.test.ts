import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blockedIn, classifyDenial } from "../../src/sessions/blocked";
import type { BlockReason } from "../../src/sessions/blocked";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";
import { asyncItems, asyncItemsThenFail } from "../support";

const fixture = (name: string): string[] =>
  readFileSync(join(import.meta.dir, "fixtures", "blocked", `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean);

function fsOf(lines: string[]): TranscriptFs {
  return {
    readdir: () => Promise.resolve([]),
    stat: () => Promise.resolve({ mtimeMs: 0 }),
    lines: () => asyncItems(lines),
  };
}

const use = (id: string, name: string, input: object, at = "2026-11-14T10:00:00.000Z") =>
  JSON.stringify({ type: "assistant", timestamp: at, message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, text: unknown, isError: boolean | "absent" = true) =>
  JSON.stringify({
    type: "user",
    timestamp: "2026-11-14T10:00:01.000Z",
    message: {
      content: [
        { type: "tool_result", tool_use_id: id, content: text, ...(isError === "absent" ? {} : { is_error: isError }) },
      ],
    },
  });
const run = (lines: string[], max?: number) => blockedIn({ fs: fsOf(lines), file: "x.jsonl", ...(max ? { max } : {}) });

describe("classifyDenial", () => {
  const reasons: BlockReason[] = ["needs_approval", "user_rejected", "classifier", "deny_rule", "safety_check"];

  for (const reason of reasons) {
    test(`the ${reason} fixture text gives ${reason}`, () => {
      const rec = JSON.parse(fixture(reason)[1]) as { message: { content: { content: string }[] } };
      expect(classifyDenial(rec.message.content[0].content)).toBe(reason);
    });
  }

  test("a classifier that gave no verdict is a classifier block", () => {
    expect(
      classifyDenial(
        "The server-side auto mode classifier gave no verdict (error), so auto mode cannot determine the safety of Bash",
      ),
    ).toBe("classifier");
  });
  test("don't ask mode is a needs_approval block", () => {
    expect(
      classifyDenial("Permission to use Bash has been denied because Claude Code is running in don't ask mode."),
    ).toBe("needs_approval");
  });
  test("an ordinary failure and an empty text are not denials", () => {
    expect(classifyDenial("Exit code 1")).toBeUndefined();
    expect(classifyDenial("")).toBeUndefined();
    expect(
      classifyDenial("<tool_use_error>Blocked: sleep 90 followed by: gh run list</tool_use_error>"),
    ).toBeUndefined();
  });
});

describe("blockedIn", () => {
  test("a denied call gives one BlockedCall with the tool, the input, the time of the call and the reason", async () => {
    const out = await run(fixture("needs_approval"));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: "toolu_needs_approval",
      at: "2026-11-14T10:00:00.000Z",
      tool: "Bash",
      input: { command: "touch /work/marker1" },
      reason: "needs_approval",
    });
    expect(out[0].text).toContain("needs approval");
  });

  test("the result text can be a list of text blocks", async () => {
    const out = await run([
      use("t1", "Bash", { command: "x" }),
      result("t1", [
        { type: "text", text: "Permission for this action was denied by the Claude Code auto mode classifier." },
      ]),
    ]);
    expect(out.map((blockedCall) => blockedCall.reason)).toEqual(["classifier"]);
  });

  test("an error with no denial text gives nothing", async () => {
    expect(await run([use("t1", "Bash", { command: "false" }), result("t1", "Exit code 1")])).toEqual([]);
  });

  test("a result without is_error true gives nothing", async () => {
    const text = "touch in '/x' needs approval.";
    expect(await run([use("t1", "Bash", {}), result("t1", text, false)])).toEqual([]);
    expect(await run([use("t2", "Bash", {}), result("t2", text, "absent")])).toEqual([]);
  });

  test("a result before its use gives nothing", async () => {
    expect(await run([result("t1", "x needs approval."), use("t1", "Bash", {})])).toEqual([]);
  });

  test("a repeated tool_use id gives one entry", async () => {
    const out = await run([
      use("t1", "Bash", { command: "a" }),
      use("t1", "Bash", { command: "a" }),
      result("t1", "a needs approval."),
    ]);
    expect(out).toHaveLength(1);
  });

  test("the same id with another tool name gives nothing (fail closed)", async () => {
    expect(await run([use("t1", "Bash", {}), use("t1", "Edit", {}), result("t1", "x needs approval.")])).toEqual([]);
  });

  test("a line over 1 MB and a half-written last line do not stop the scan", async () => {
    const big = "x".repeat(2_000_000);
    const out = await run([
      big,
      use("t1", "Bash", { command: "a" }),
      result("t1", "a needs approval."),
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2"',
    ]);
    expect(out.map((blockedCall) => blockedCall.id)).toEqual(["t1"]);
  });

  test("results are newest first and capped at max", async () => {
    const lines: string[] = [];
    for (let index = 1; index <= 5; index++)
      lines.push(
        use(`t${index}`, "Bash", { command: `c${index}` }, `2026-11-14T10:00:0${index}.000Z`),
        result(`t${index}`, `c${index} needs approval.`),
      );
    const out = await run(lines, 3);
    expect(out.map((blockedCall) => blockedCall.id)).toEqual(["t5", "t4", "t3"]);
  });

  test("a tool_use without an object input still lists with an empty input", async () => {
    const out = await run([
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } }),
      result("t1", "x needs approval."),
    ]);
    expect(out[0]).toMatchObject({ tool: "Bash", input: {} });
  });
});

describe("blockedIn transcript reads", () => {
  const DENIED = "x needs approval.";

  test("a line that is not JSON is skipped and the pair around it still gives an entry", async () => {
    const out = await run([
      use("t1", "Bash", { command: "a" }),
      '{"type":"user","message":{"content":[{"type":"tool_result" this is not json',
      result("t1", DENIED),
    ]);
    expect(out.map((blockedCall) => blockedCall.id)).toEqual(["t1"]);
  });

  test("a half-written last result leaves the use without an entry", async () => {
    const half = result("t1", DENIED).slice(0, -15);
    expect(await run([use("t1", "Bash", {}), half])).toEqual([]);
  });

  test("a read that fails half way keeps the entries found before the failure", async () => {
    const lines = () =>
      asyncItemsThenFail(
        [use("t1", "Bash", {}), result("t1", DENIED), use("t2", "Bash", {}), result("t2", DENIED)],
        new Error("EIO"),
      );
    const failing: TranscriptFs = { ...fsOf([]), lines };
    const out = await blockedIn({ fs: failing, file: "x.jsonl" });
    expect(out.map((blockedCall) => blockedCall.id)).toEqual(["t2", "t1"]);
  });

  test("a read that fails before the first line gives an empty list", async () => {
    const failing: TranscriptFs = { ...fsOf([]), lines: () => asyncItemsThenFail([], new Error("ENOENT")) };
    expect(await blockedIn({ fs: failing, file: "x.jsonl" })).toEqual([]);
  });

  test("the entries come newest first in the order the results were read, not the order of the calls", async () => {
    const out = await run([
      use("a", "Bash", {}),
      use("b", "Bash", {}),
      use("c", "Bash", {}),
      result("c", DENIED),
      result("a", DENIED),
      result("b", DENIED),
    ]);
    expect(out.map((blockedCall) => blockedCall.id)).toEqual(["b", "a", "c"]);
  });

  test("the cap drops the oldest entry, and the default is 200", async () => {
    const lines: string[] = [];

    for (let index = 0; index < 205; index++) lines.push(use(`t${index}`, "Bash", {}), result(`t${index}`, DENIED));

    const out = await run(lines);
    expect(out).toHaveLength(200);
    expect(out[0].id).toBe("t204");
    expect(out[199].id).toBe("t5");
  });

  test("the pending list keeps 1000 uses: the oldest is dropped and never gives an entry", async () => {
    const lines: string[] = [];
    for (let index = 0; index < 1001; index++) lines.push(use(`p${index}`, "Bash", {}));
    lines.push(result("p0", DENIED), result("p1000", DENIED));
    expect((await run(lines)).map((blockedCall) => blockedCall.id)).toEqual(["p1000"]);
  });

  test("a use after its result is ignored, and a second result for the id adds nothing", async () => {
    const out = await run([use("t1", "Bash", {}), result("t1", DENIED), use("t1", "Bash", {}), result("t1", DENIED)]);
    expect(out).toHaveLength(1);
  });

  test("a result for an id with no use, or with a non-string id, is ignored", async () => {
    const odd = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: 7, content: DENIED, is_error: true }] },
    });
    expect(await run([result("nope", DENIED), odd])).toEqual([]);
  });

  test("a third use of an id that two tool names poisoned does not revive it", async () => {
    const out = await run([use("t1", "Bash", {}), use("t1", "Edit", {}), use("t1", "Bash", {}), result("t1", DENIED)]);
    expect(out).toEqual([]);
  });

  test("a use without a string id or a string name, or that is not a tool_use block, is ignored", async () => {
    const odd = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: 5, name: "Bash", input: {} },
          { type: "tool_use", id: "t2", name: 7, input: {} },
          { type: "tool_use", name: "Bash", input: {} },
          { type: "text", id: "t3", name: "Bash", text: "tool_use" },
          null,
        ],
      },
    });
    const answers = ["5", "t2", "t3"].map((id) => result(id, DENIED));
    expect(await run([odd, ...answers])).toEqual([]);
  });

  test("a use with no timestamp has an empty time", async () => {
    const noTime = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
    });
    expect((await run([noTime, result("t1", DENIED)]))[0].at).toBe("");
  });

  test("a result only counts in a user record and a use only in an assistant record", async () => {
    const asUser = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
    });
    const resultInAssistant = result("t2", DENIED).replace('"type":"user"', '"type":"assistant"');
    expect(await run([asUser, result("t1", DENIED), use("t2", "Bash", {}), resultInAssistant])).toEqual([]);
  });

  test("a record whose content is not an array is ignored", async () => {
    const text = JSON.stringify({ type: "assistant", message: { content: 'a "tool_use" in plain text' } });
    expect(await run([text, "[]", '"tool_result"'])).toEqual([]);
  });

  test("is_error must be the boolean true", async () => {
    for (const flag of ["true", 1, null]) {
      const line = JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: DENIED, is_error: flag }] },
      });
      expect(await run([use("t1", "Bash", {}), line])).toEqual([]);
    }
  });

  test("a result content that is neither text nor a list of blocks has no text and gives nothing", async () => {
    for (const content of [5, null, { text: DENIED }]) {
      expect(await run([use("t1", "Bash", {}), result("t1", content)])).toEqual([]);
    }
  });

  test("the text of a block list is the text blocks joined with nothing between them", async () => {
    const out = await run([
      use("t1", "Bash", {}),
      result("t1", [{ type: "text", text: "touch needs " }, { type: "image" }, { type: "text", text: "approval." }]),
    ]);
    expect(out[0].text).toBe("touch needs approval.");
  });
});
