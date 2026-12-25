import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTrustedWin, trustKey, windowsTrust } from "../../../src/platform/windows/trust";
import { HttpError } from "../../../src/shared/HttpError";
import { rejection } from "../../support";

const trusted = (extra: object = {}) => ({ hasTrustDialogAccepted: true, ...extra });

describe("isTrustedWin", () => {
  test("a backslash path is looked up in its forward-slash form", async () => {
    const doc = { projects: { "C:/work/proj": trusted() } };
    expect(await isTrustedWin(doc, "C:\\work\\proj")).toBe(true);
    expect(await isTrustedWin(doc, "C:/work/proj")).toBe(true);
  });

  test("a backslash-only entry does not count: claude ignores it", async () => {
    expect(await isTrustedWin({ projects: { "C:\\work\\proj": trusted() } }, "C:\\work\\proj")).toBe(false);
  });

  test("the case must match exactly", async () => {
    const doc = { projects: { "c:/work/proj": trusted() } };
    expect(await isTrustedWin(doc, "C:\\work\\proj")).toBe(false);
  });

  test("a trusted parent covers a child, up to the drive root", async () => {
    expect(await isTrustedWin({ projects: { "C:/work": trusted() } }, "C:\\work\\a\\b")).toBe(true);
    expect(await isTrustedWin({ projects: { "C:/": trusted() } }, "C:\\work\\a")).toBe(true);
    expect(await isTrustedWin({ projects: { "C:/other": trusted() } }, "C:\\work\\a")).toBe(false);
    expect(await isTrustedWin({ projects: { "D:/work": trusted() } }, "C:\\work")).toBe(false);
  });

  test("an entry without hasTrustDialogAccepted true does not count", async () => {
    expect(await isTrustedWin({ projects: { "C:/w": { hasTrustDialogAccepted: false } } }, "C:\\w")).toBe(false);
    expect(await isTrustedWin({ projects: { "C:/w": {} } }, "C:\\w")).toBe(false);
    expect(await isTrustedWin({ projects: { "C:/w": "yes" } }, "C:\\w")).toBe(false);
  });

  test("a missing or odd document trusts nothing", async () => {
    for (const doc of [null, undefined, [], "x", {}, { projects: null }, { projects: [] }])
      expect(await isTrustedWin(doc, "C:\\w")).toBe(false);
  });

  test("a prototype key is not an entry", async () => {
    expect(await isTrustedWin({ projects: {} }, "C:\\constructor")).toBe(false);
  });
});

test("trustKey", () => {
  expect(trustKey("C:\\Users\\kir\\proj")).toBe("C:/Users/kir/proj");
  expect(trustKey("C:/already/fine")).toBe("C:/already/fine");
});

describe("windowsTrust", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "wtrust-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const file = () => join(home, ".claude.json");
  const read = async () =>
    JSON.parse(await readFile(file(), "utf8")) as {
      projects: Record<string, unknown>;
      [key: string]: unknown;
    };

  test("a missing file trusts nothing, and add creates it with the forward-slash key", async () => {
    const trustStore = windowsTrust();
    expect(await (await trustStore.checker(home))("C:\\w\\p")).toBe(false);
    await trustStore.add({ home }, "C:\\w\\p");
    expect(await read()).toEqual({ projects: { "C:/w/p": { hasTrustDialogAccepted: true } } });
    expect(await (await trustStore.checker(home))("C:\\w\\p")).toBe(true);
  });

  // Issue 234: `claude` refused a repository below a trusted folder, and the node had said that it was trusted.
  test("a trusted parent does not cover a git repository in it", async () => {
    const real = await realpath(home);
    await mkdir(join(real, "repo", ".git"), { recursive: true });
    await mkdir(join(real, "plain"));
    await writeFile(file(), JSON.stringify({ projects: { [trustKey(real)]: trusted() } }));
    const check = await windowsTrust().checker(home);
    expect(await check(join(real, "plain"))).toBe(true);
    expect(await check(join(real, "repo"))).toBe(false);
    await windowsTrust().add({ home }, join(real, "repo"));
    expect(await (await windowsTrust().checker(home))(join(real, "repo"))).toBe(true);
  });

  test("add keeps other keys and other fields of the entry, and leaves no temporary file", async () => {
    await writeFile(
      file(),
      JSON.stringify({ userID: "u", projects: { "C:/w/p": { allowedTools: ["x"] }, "C:/o": trusted() } }),
    );
    await windowsTrust().add({ home }, "C:\\w\\p");
    expect(await read()).toEqual({
      userID: "u",
      projects: { "C:/w/p": { allowedTools: ["x"], hasTrustDialogAccepted: true }, "C:/o": trusted() },
    });
    expect(await readdir(home)).toEqual([".claude.json"]);
  });

  test("a file that is not valid JSON is refused and left alone", async () => {
    await writeFile(file(), "{ nope");
    expect(await rejection(windowsTrust().add({ home }, "C:\\w"))).toBeInstanceOf(HttpError);
    expect(await readFile(file(), "utf8")).toBe("{ nope");
    expect(await readdir(home)).toEqual([".claude.json"]);
  });

  test("a file that is not a JSON object is refused", async () => {
    await writeFile(file(), "[1]");
    expect((await rejection(windowsTrust().add({ home }, "C:\\w"))).message).toContain("not a JSON object");
  });

  test("a file that is too large is refused", async () => {
    await writeFile(file(), JSON.stringify({ pad: "x".repeat(1024 * 1024 + 10) }));
    expect((await rejection(windowsTrust().add({ home }, "C:\\w"))).message).toContain("too large");
  });

  test("parallel adds all land", async () => {
    const trustStore = windowsTrust();
    await Promise.all(["a", "b", "c", "d", "e"].map((count) => trustStore.add({ home }, `C:\\w\\${count}`)));
    expect(Object.keys((await read()).projects).sort()).toEqual(["C:/w/a", "C:/w/b", "C:/w/c", "C:/w/d", "C:/w/e"]);
  });
});
