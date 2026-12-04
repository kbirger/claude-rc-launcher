import { describe, expect, test } from "bun:test";
import { createReleaseList } from "../../src/updates/releaselist";
import { requestUrl } from "../support";

interface Rel {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string;
}
const four: Rel[] = ["v0.22.3", "v0.22.2", "v0.22.1", "v0.22.0"].map((tag_name) => ({ tag_name }));

function setup(releases: Rel[] | Error = four) {
  let now = Date.parse("2026-11-13T00:00:00Z");
  const urls: string[] = [];
  let next: Rel[] | Error = releases;
  const fetchFake = ((url: string | URL | Request) => {
    urls.push(requestUrl(url));
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(
      new Response(
        JSON.stringify(
          next.map((rel) => ({
            name: rel.tag_name,
            body: `notes ${rel.tag_name}`,
            html_url: `https://example/${rel.tag_name}`,
            published_at: "2026-11-01T00:00:00Z",
            ...rel,
          })),
        ),
        { status: 200 },
      ),
    );
  }) as unknown as typeof fetch;
  const list = createReleaseList({ fetch: fetchFake, now: () => now });
  return {
    list,
    urls,
    advance: (ms: number) => {
      now += ms;
    },
    set: (error: Rel[] | Error) => {
      next = error;
    },
  };
}

describe("createReleaseList", () => {
  test("a test build reads the notes of the release with its number", async () => {
    const notes = await setup().list.between("0.22.2-test.main.abcdef0", "0.22.2");
    expect(notes.releases.map((release) => release.version)).toEqual(["0.22.2"]);
    expect(notes.complete).toBe(true);
  });

  test("a code block in typed steps keeps its comments, lists and indentation", async () => {
    const body =
      "### Breaking changes\nRun this:\n```sh\n# back up\n- one\n  two\n```\nThen restart.\n### Features\n- a";
    const releaseNotes = await setup([
      { tag_name: "v0.22.1", body },
      { tag_name: "v0.22.0", body: "" },
    ]).list.between("0.22.0", "0.22.1");
    expect(releaseNotes.releases[0]).toMatchObject({
      breakingSteps: "Run this:\n```sh\n# back up\n- one\n  two\n```\nThen restart.",
    });
  });

  test("a code block that cliff.toml indented loses only that indentation", async () => {
    const body = "### Manual update\n- run:\n\n  ```\n  - a\n    b\n  ```\n";
    const releaseNotes = await setup([
      { tag_name: "v0.22.1", body },
      { tag_name: "v0.22.0", body: "" },
    ]).list.between("0.22.0", "0.22.1");
    expect(releaseNotes.releases[0]).toMatchObject({ manualSteps: "run:\n\n```\n- a\n  b\n```" });
  });

  test("hub and node headings set their own flags and steps", async () => {
    const releaseNotes = await setup([
      { tag_name: "v0.22.1", body: "### Manual update (hub)\r\n- on the hub." },
      { tag_name: "v0.22.0", body: "" },
    ]).list.between("0.22.0", "0.22.1");
    expect(releaseNotes).toMatchObject({ manual: false, manualHub: true, manualNode: false });
    expect(releaseNotes.releases[0]).toMatchObject({ manualHubSteps: "on the hub." });
    expect(releaseNotes.releases[0]).not.toHaveProperty("manualSteps");
  });

  test("each release carries its step sections as paragraphs, without the other sections", async () => {
    const releaseNotes = await setup([
      {
        tag_name: "v0.22.1",
        body: "### Breaking changes\r\n- move it.\r\n  1. one\r\n- and this\r\n\r\n### Manual update\r\n- run it.\r\n\r\n### Features\r\n- a",
      },
      { tag_name: "v0.22.0", body: "" },
    ]).list.between("0.22.0", "0.22.1");
    expect(releaseNotes.releases[0]).toMatchObject({
      breakingSteps: "move it.\n1. one\n\nand this",
      manualSteps: "run it.",
    });
  });

  test("flags come from heading lines in the range, with CRLF too", async () => {
    const releaseNotes = await setup([
      { tag_name: "v0.22.2", body: "### Breaking changes\r\n- x\r\n" },
      { tag_name: "v0.22.1", body: "### Manual update\n- y" },
      { tag_name: "v0.22.0", body: "" },
    ]).list.between("0.22.0", "0.22.2");
    expect(releaseNotes).toMatchObject({ breaking: true, manual: true });
  });
  test("a heading outside the range or inside a line sets no flag", async () => {
    const releaseNotes = await setup([
      { tag_name: "v0.22.1", body: "- about ### Manual update\n  ### Breaking changes" },
      { tag_name: "v0.22.0", body: "### Manual update" },
    ]).list.between("0.22.0", "0.22.1");
    expect(releaseNotes).toMatchObject({ breaking: false, manual: false, manualHub: false, manualNode: false });
  });
  test("an incomplete range keeps the flags it found", async () => {
    const releaseNotes = await setup([{ tag_name: "v0.22.1", body: "### Manual update" }]).list.between(
      "0.21.0",
      "0.22.1",
    );
    expect(releaseNotes).toMatchObject({ complete: false, manual: true });
  });

  test("returns the releases above from up to and including to, newest first", async () => {
    const releaseNotes = await setup().list.between("0.22.0", "0.22.2");
    expect(releaseNotes.releases.map((releaseNote) => releaseNote.version)).toEqual(["0.22.2", "0.22.1"]);
    expect(releaseNotes.complete).toBe(true);
    expect(releaseNotes.releases[0]).toEqual({
      version: "0.22.2",
      name: "v0.22.2",
      body: "notes v0.22.2",
      url: "https://example/v0.22.2",
      publishedAt: "2026-11-01T00:00:00Z",
    });
  });

  test("a local build counts as its release", async () => {
    const releaseNotes = await setup().list.between("0.22.1+feat-x.abc123", "0.22.3");
    expect(releaseNotes.releases.map((releaseNote) => releaseNote.version)).toEqual(["0.22.3", "0.22.2"]);
    expect(releaseNotes.complete).toBe(true);
  });

  test("from equal to to gives an empty list and complete true", async () => {
    expect(await setup().list.between("0.22.1", "0.22.1")).toEqual({
      releases: [],
      complete: true,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
  });

  test("from newer than the whole list gives an empty list and complete false", async () => {
    expect(await setup().list.between("0.23.0", "0.24.0")).toEqual({
      releases: [],
      complete: false,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
  });

  test("from not in the list gives the known newer releases and complete false", async () => {
    const releaseNotes = await setup().list.between("0.21.0", "0.22.1");
    expect(releaseNotes.releases.map((releaseNote) => releaseNote.version)).toEqual(["0.22.1", "0.22.0"]);
    expect(releaseNotes.complete).toBe(false);
  });

  test("an unknown version such as dev gives an empty list and complete true", async () => {
    const harness = setup();
    expect(await harness.list.between("dev", "0.22.3")).toEqual({
      releases: [],
      complete: true,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
    expect(await harness.list.between("0.22.0", "dev")).toEqual({
      releases: [],
      complete: true,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
  });

  test("skips a test build even when GitHub does not mark it as a prerelease", async () => {
    const harness = setup([{ tag_name: "v0.22.3-test.ssh.5bf4ca1" }, ...four]);
    const releaseNotes = await harness.list.between("0.22.0", "0.22.3");
    expect(releaseNotes.releases.map((releaseNote) => releaseNote.version)).toEqual(["0.22.3", "0.22.2", "0.22.1"]);
  });

  test("the notes between a test build and an older release are empty", async () => {
    const releaseNotes = await setup().list.between("0.22.4-test.ssh.5bf4ca1", "0.22.3");
    expect(releaseNotes).toEqual({
      releases: [],
      complete: true,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
  });

  test("skips drafts and prereleases", async () => {
    const releaseNotes = await setup([
      { tag_name: "v0.22.3", draft: true },
      { tag_name: "v0.22.2", prerelease: true },
      { tag_name: "v0.22.1" },
      { tag_name: "v0.22.0" },
    ]).list.between("0.22.0", "0.22.3");
    expect(releaseNotes.releases.map((releaseNote) => releaseNote.version)).toEqual(["0.22.1"]);
  });

  test("one fetch serves two calls inside the cache time, and a failure serves the last good list and does not call again for 60 seconds", async () => {
    const harness = setup();
    await harness.list.between("0.22.0", "0.22.3");
    harness.advance(4 * 60_000);
    await harness.list.between("0.22.0", "0.22.3");
    expect(harness.urls.length).toBe(1);
    harness.advance(2 * 60_000);
    harness.set(new Error("offline"));
    const releaseNotes = await harness.list.between("0.22.0", "0.22.3");
    expect(releaseNotes.releases.length).toBe(3);
    expect(harness.urls.length).toBe(2);
    harness.advance(30_000);
    expect((await harness.list.between("0.22.0", "0.22.3")).releases.length).toBe(3);
    expect(harness.urls.length).toBe(2);
    harness.advance(31_000);
    harness.set(four);
    await harness.list.between("0.22.0", "0.22.3");
    expect(harness.urls.length).toBe(3);
  });

  test("with no good list and a failed fetch it gives an empty list and complete false", async () => {
    expect(await setup(new Error("offline")).list.between("0.22.0", "0.22.3")).toEqual({
      releases: [],
      complete: false,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
  });

  test("the request is for releases?per_page=100 of RELEASE_REPO", async () => {
    const harness = setup();
    await harness.list.between("0.22.0", "0.22.3");
    expect(harness.urls).toEqual(["https://api.github.com/repos/kbirger/claude-rc-launcher/releases?per_page=100"]);
  });

  test("from above to gives an empty list and complete true, with no fetch", async () => {
    const harness = setup();
    expect(await harness.list.between("0.22.3", "0.22.1")).toEqual({
      releases: [],
      complete: true,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
    expect(await harness.list.between("0.24.0", "0.23.0")).toEqual({
      releases: [],
      complete: true,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
    expect(harness.urls.length).toBe(0);
    const down = setup(new Error("offline"));
    expect(await down.list.between("0.22.3", "0.22.1")).toEqual({
      releases: [],
      complete: true,
      breaking: false,
      manual: false,
      manualHub: false,
      manualNode: false,
    });
    expect(down.urls.length).toBe(0);
  });

  test("a to above the newest cached release forces one refresh, and the new release makes the answer complete", async () => {
    const harness = setup();
    await harness.list.between("0.22.0", "0.22.3");
    harness.advance(10_000);
    harness.set([{ tag_name: "v0.23.0" }, ...four]);
    const releaseNotes = await harness.list.between("0.22.3", "0.23.0");
    expect(releaseNotes.releases.map((releaseNote) => releaseNote.version)).toEqual(["0.23.0"]);
    expect(releaseNotes.complete).toBe(true);
    expect(harness.urls.length).toBe(2);
  });

  test("a to that stays unlisted gives complete false and does not fetch again inside 60 seconds", async () => {
    const harness = setup();
    await harness.list.between("0.22.0", "0.22.3");
    harness.advance(10_000);
    const releaseNotes = await harness.list.between("0.22.1", "0.24.0");
    expect(releaseNotes.releases.map((releaseNote) => releaseNote.version)).toEqual(["0.22.3", "0.22.2"]);
    expect(releaseNotes.complete).toBe(false);
    expect(harness.urls.length).toBe(2);
    harness.advance(30_000);
    expect((await harness.list.between("0.22.1", "0.24.0")).complete).toBe(false);
    expect(harness.urls.length).toBe(2);
    harness.advance(31_000);
    await harness.list.between("0.22.1", "0.24.0");
    expect(harness.urls.length).toBe(3);
  });

  test("a to at or below the newest release makes no extra fetch", async () => {
    const harness = setup();
    await harness.list.between("0.22.0", "0.22.3");
    await harness.list.between("0.22.0", "0.22.2");
    await harness.list.between("0.22.1", "0.22.3");
    expect(harness.urls.length).toBe(1);
  });
});
