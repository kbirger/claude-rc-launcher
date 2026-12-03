import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const dirs: string[] = [];

function run(cmd: string[], cwd: string): string {
  const syncSubprocess = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (syncSubprocess.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${syncSubprocess.stderr.toString()}`);
  return syncSubprocess.stdout.toString();
}

// Makes a temporary repository. The tag v0.22.3 goes after the first group.
function repo(commits: string[][]): string {
  const dir = mkdtempSync(join(tmpdir(), "cliff-"));
  dirs.push(dir);
  run(["git", "init", "-q", "-b", "main"], dir);
  run(["git", "config", "user.name", "Test"], dir);
  run(["git", "config", "user.email", "test@example.com"], dir);
  run(["git", "config", "commit.gpgsign", "false"], dir);
  commits.forEach((group, index) => {
    for (const subject of group) run(["git", "commit", "--allow-empty", "-q", "-m", subject], dir);
    if (index === 0) run(["git", "tag", "v0.22.3"], dir);
  });
  return dir;
}

function cliff(dir: string, args: string[]): string {
  return run(["bunx", "git-cliff", "--config", join(root, "cliff.toml"), "--repository", dir, ...args], root);
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("cliff.toml", () => {
  test("groups feat fix and perf in that order, and puts the rest in Other", () => {
    const dir = repo([
      ["feat: old"],
      ["perf: faster", "fix: bug", "feat: new thing", "refactor: tidy", "plain subject"],
    ]);
    const out = cliff(dir, ["--unreleased", "--tag", "v0.23.0"]);
    const at = ["### Features", "### Fixes", "### Performance", "### Other"].map((item) => out.indexOf(item));
    expect(at.every((item) => item >= 0)).toBe(true);
    expect([...at].sort((left, right) => left - right)).toEqual(at);
    expect(out.indexOf("Plain subject")).toBeGreaterThan(at[3]);
  });

  test("leaves out docs, test, chore, ci, build, style and merge lines", () => {
    const dir = repo([
      ["feat: old"],
      ["feat: keep me", "docs: a", "test: b", "chore: c", "ci: d", "build: e", "style: f", "Merge branch 'x'"],
    ]);
    const out = cliff(dir, ["--unreleased", "--tag", "v0.23.0"]);
    expect(out).toContain("Keep me");

    for (const item of ["docs", "test", "chore", "ci", "build", "style", "Merge"]) {
      expect(out).not.toMatch(new RegExp(`(^|- |: )${item}\\b`, "m"));
    }
  });

  test("keeps the scope and turns (#12) into a pull request link", () => {
    const dir = repo([["feat: old"], ["feat(web): Add x (#12)"]]);
    const out = cliff(dir, ["--unreleased", "--tag", "v0.23.0"]);
    expect(out).toContain("web: Add x");
    expect(out).toContain("[#12](https://github.com/kbirger/claude-rc-launcher/pull/12)");
  });

  test("bumped version: fix only gives 0.22.4", () => {
    const dir = repo([["feat: old"], ["fix: a"]]);
    expect(cliff(dir, ["--bumped-version"]).trim().replace(/^v/, "")).toBe("0.22.4");
  });

  test("bumped version: feat gives 0.23.0", () => {
    const dir = repo([["feat: old"], ["feat: a", "fix: b"]]);
    expect(cliff(dir, ["--bumped-version"]).trim().replace(/^v/, "")).toBe("0.23.0");
  });

  test("bumped version: feat! gives 0.23.0", () => {
    const dir = repo([["feat: old"], ["feat!: a"]]);
    expect(cliff(dir, ["--bumped-version"]).trim().replace(/^v/, "")).toBe("0.23.0");
  });

  test("bumped version: only docs commits after the tag", () => {
    const dir = repo([["feat: old"], ["docs: a", "chore: b"]]);
    // Task 6 stops the workflow when this equals the latest tag: that means "no release".
    expect(cliff(dir, ["--bumped-version"]).trim()).toBe("v0.22.3");
  });

  const notes = (...commits: string[]) => cliff(repo([["feat: old"], commits]), ["--unreleased", "--tag", "v0.23.0"]);

  test("writes the BREAKING CHANGE steps, also for a skipped type", () => {
    const out = notes("chore: drop key\n\nBREAKING CHANGE: the key is gone.\n1. Remove it.");
    expect(out).toContain("### Breaking changes\n- the key is gone.\n  1. Remove it.");
    expect(out).toContain("### Other\n- Drop key");
  });
  test("a bare ! shows the subject, also for a skipped type", () => {
    const out = notes("ci!: new runner");
    expect(out).toContain("### Breaking changes\n- new runner");
    expect(out).toContain("### Other");
  });
  test("writes MANUAL-UPDATE steps in any letter case", () => {
    const out = notes("ci: runner\n\nManual-Update: run the command.");
    expect(out).toContain("### Manual update\n- run the command.");
  });
  test("words in a subject make no section", () => {
    const out = notes("fix: mention MANUAL-UPDATE and BREAKING CHANGE");
    expect(out).not.toContain("### Breaking changes");
    expect(out).not.toContain("### Manual update");
  });
  test("a 'Word: text' line ends a footer", () => {
    const out = notes("fix: a\n\nMANUAL-UPDATE: first.\nNote: second.");
    expect(out).toContain("### Manual update\n- first.");
    expect(out).not.toContain("second.");
  });

  test("a footer in a squash message ends where the next commit starts", () => {
    const out = notes(
      "feat: a (#9)\n\n* feat: a\n\nBREAKING CHANGE: move it.\n\nMANUAL-UPDATE: run it.\n\n* docs: later\n\n---------\n\nCo-authored-by: X <x@y>",
    );
    expect(out).toContain("### Breaking changes\n- move it.\n\n### Manual update\n- run it.\n");
    expect(out).not.toContain("docs: later");
    expect(out).not.toContain("---");
  });

  test("a subject without a type keeps both markers, also in any letter case and for a skipped word", () => {
    for (const subject of ["Move the config (#12)", "docs and more", 'Revert "feat: a"']) {
      const out = notes(
        `${subject}\n\n* feat: a\n\nManual-Update: run it.\n\nBREAKING CHANGE: moved.\n\n* docs: later`,
      );
      expect(out).toContain("### Breaking changes\n- moved.\n\n### Manual update\n- run it.\n");
    }
  });

  test("CRLF line ends do not leak the next commit into the steps", () => {
    const dir = repo([["feat: old"]]);
    const message = "feat: a\r\n\r\nMANUAL-UPDATE: run it.\r\n\r\n* fix: b\r\n";
    run(["git", "commit", "--allow-empty", "--cleanup=verbatim", "-q", "-m", message], dir);
    const out = cliff(dir, ["--unreleased", "--tag", "v0.23.0"]);
    expect(out).toContain("### Manual update\n- run it.\n");
    expect(out).not.toContain("fix: b");
  });

  test("a subject without a type does not mix the markers when BREAKING CHANGE comes first", () => {
    const out = notes("Move it\n\nBREAKING CHANGE: moved.\nMANUAL-UPDATE: run it.");
    expect(out).toContain("### Breaking changes\n- moved.\n\n### Manual update\n- run it.\n");
  });

  test("hub and node footers get their own sections", () => {
    const out = notes(
      "chore: a\n\nMANUAL-UPDATE-HUB: on the hub.\nManual-Update-Node: on a node.\nMANUAL-UPDATE: on both.",
    );
    expect(out).toContain("### Manual update\n- on both.\n");
    expect(out).toContain("### Manual update (hub)\n- on the hub.\n");
    expect(out).toContain("### Manual update (node)\n- on a node.\n");
    expect(out).toContain("### Other");
  });

  test("a subject without a type keeps every hub and node footer", () => {
    const out = notes(
      "Move it\n\n* a\n\nManual-Update-Hub: hub one.\n\n* b\n\nMANUAL-UPDATE-HUB: hub two.\nMANUAL-UPDATE-NODE: node one.",
    );
    expect(out).toContain("### Manual update (hub)\n- hub one.\n- hub two.\n");
    expect(out).toContain("### Manual update (node)\n- node one.\n");
    expect(out).not.toContain("### Manual update\n");
  });

  test("a typed squash keeps every BREAKING CHANGE footer once", () => {
    const out = notes("feat!: big\n\n* feat!: a\n\nBREAKING CHANGE: first.\n\n* fix!: b\n\nBREAKING-CHANGE: second.");
    expect(out).toContain("### Breaking changes\n- first.\n- second.\n\n");
  });

  test("a subject without a type reads the hyphen form of BREAKING CHANGE", () => {
    const out = notes("Big change\n\nBREAKING-CHANGE: hyphen form.");
    expect(out).toContain("### Breaking changes\n- hyphen form.\n");
  });

  test("a step line that starts with a marker name without a colon stays", () => {
    const out = notes("Move it\n\nMANUAL-UPDATE: run it.\nMANUAL-UPDATE-HUB steps are separate.");
    expect(out).toContain("- run it.\n  MANUAL-UPDATE-HUB steps are separate.");
  });
});
