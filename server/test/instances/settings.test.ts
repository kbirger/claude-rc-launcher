import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS,
  SETTINGS_HELP,
  argsWith,
  settingsFromArgs,
  settingsHelpFor,
} from "../../src/instances/settings";
import { defined } from "../support";

describe("sshRequests", () => {
  test("default settings have sshRequests false", () => {
    expect(DEFAULT_SETTINGS.sshRequests).toBe(false);
    expect(settingsFromArgs([]).sshRequests).toBe(false);
  });
  test("the help entry has the label and explains both values", () => {
    const entry = defined(SETTINGS_HELP.settings.find((setting) => setting.key === "sshRequests"));
    expect(entry.label).toBe("Allow SSH requests");
    expect(entry.values.map((value) => value.value)).toEqual([false, true]);
    for (const value of entry.values) expect(value.explanation.length).toBeGreaterThan(0);
  });
});

describe("sudoRequests", () => {
  test("default settings have sudoRequests false", () => {
    expect(DEFAULT_SETTINGS.sudoRequests).toBe(false);
    expect(settingsFromArgs([]).sudoRequests).toBe(false);
  });
  test("the help entry has the label and the text of the spec", () => {
    const entry = defined(SETTINGS_HELP.settings.find((setting) => setting.key === "sudoRequests"));
    expect(entry.label).toBe("Allow sudo requests");
    expect(entry.values.map((value) => value.value)).toEqual([false, true]);
    expect(defined(entry.values.find((value) => value.value === true)).explanation).toBe(
      "A session can ask to run one command as root with claude-rc sudo. The owner approves each command on the authentik page.",
    );
  });
  test("the limits name the Windows elevate service, not Linux only", () => {
    const entry = defined(SETTINGS_HELP.settings.find((setting) => setting.key === "sudoRequests"));
    expect(entry.limits).toContain(
      "This needs a Linux node, or a Windows node with the elevate service (install.ps1 -Sudo).",
    );
  });
  test("a node that cannot do sudo leaves the setting out, and the SSH setting stays", () => {
    const keys = settingsHelpFor(true, false).settings.map((setting) => setting.key);
    expect(keys).toEqual(["createSession", "spawnMode", "sshRequests"]);
    expect(settingsHelpFor(false, true).settings.map((setting) => setting.key)).toEqual([
      "createSession",
      "spawnMode",
      "sudoRequests",
    ]);
  });
});

describe("settingsHelpFor", () => {
  test("a node where SSH works offers the SSH setting", () => {
    expect(settingsHelpFor(true, true)).toEqual(SETTINGS_HELP);
  });
  test("a node where SSH does not work leaves the SSH setting out, because the hub refuses it there", () => {
    expect(settingsHelpFor(false, false).settings.map((setting) => setting.key)).toEqual([
      "createSession",
      "spawnMode",
    ]);
  });
  test("the help offers sshRequests when SSH works", () => {
    expect(settingsHelpFor(true, true).settings.some((setting) => setting.key === "sshRequests")).toBe(true);
  });
  test("the help hides sshRequests when SSH does not work", () => {
    expect(settingsHelpFor(false, true).settings.some((setting) => setting.key === "sshRequests")).toBe(false);
  });
});

describe("settingsFromArgs", () => {
  test("reads both flags", () => {
    expect(settingsFromArgs(["--spawn", "same-dir", "--no-create-session-in-dir"])).toEqual({
      createSession: false,
      spawnMode: "same-dir",
      sshRequests: false,
      sudoRequests: false,
    });
  });
  test("defaults", () => {
    expect(settingsFromArgs([])).toEqual(DEFAULT_SETTINGS);
  });
  test("reads --spawn=worktree", () => {
    expect(settingsFromArgs(["--spawn=worktree"]).spawnMode).toBe("worktree");
  });
});

describe("argsWith", () => {
  test("replaces managed flags and keeps the others", () => {
    expect(
      argsWith(["--spawn", "same-dir", "--no-create-session-in-dir", "--permission-mode", "plan"], {
        createSession: true,
        spawnMode: "worktree",
        sshRequests: false,
        sudoRequests: false,
      }),
    ).toEqual(["--permission-mode", "plan", "--spawn", "worktree"]);
  });
  test("adds flags to an empty list", () => {
    expect(
      argsWith([], { createSession: false, spawnMode: "same-dir", sshRequests: false, sudoRequests: false }),
    ).toEqual(["--spawn", "same-dir", "--no-create-session-in-dir"]);
  });
  test("removes --spawn=x and --create-session-in-dir", () => {
    expect(argsWith(["--spawn=worktree", "--create-session-in-dir", "-v"], DEFAULT_SETTINGS)).toEqual([
      "-v",
      "--spawn",
      "same-dir",
    ]);
  });
});

describe("SETTINGS_HELP", () => {
  test("describes every setting", () => {
    expect(SETTINGS_HELP.settings.length).toBe(4);
    for (const setting of SETTINGS_HELP.settings)
      for (const value of setting.values) expect(value.explanation.length).toBeGreaterThan(0);
  });
  test("createSession text says how sessions come back", () => {
    const vals = defined(SETTINGS_HELP.settings.find((setting) => setting.key === "createSession")).values;
    const on = defined(vals.find((val) => val.value === true)).explanation;
    const off = defined(vals.find((val) => val.value === false)).explanation;
    expect(on).toContain("claude.ai");
    expect(on).toContain("four hours");
    expect(on).not.toContain("brings back its recorded sessions");
    expect(off).toContain("archives");
    expect(off).toContain("none comes back");
    expect(off).toContain("refuses to start");
  });
  test("worktree needs a git repository", () => {
    const result = defined(
      defined(SETTINGS_HELP.settings.find((setting) => setting.key === "spawnMode")).values.find(
        (value) => value.value === "worktree",
      ),
    );
    expect(result.explanation).toContain("git repository");
  });
});
