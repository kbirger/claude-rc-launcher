import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setprivWrap } from "../../../src/platform/linux/asuser";
import { bunRunner } from "../../../src/shared/runner";
import type { Runner } from "../../../src/shared/runner";
import { SSH_SKILL, ensureSkill } from "../../../src/ssh/node/skill";
import type { SkillUser } from "../../../src/ssh/node/skill";
import { SUDO_SKILL } from "../../../src/sudo/node/skill";

// Every test uses a temporary folder as the home. No test reaches a real home.

let root: string;
let home: string;
const logged: string[] = [];
const notRoot = () => false;
const noRun: Runner = () => Promise.reject(new Error("the runner must not be called"));
const log = (line: string) => void logged.push(line);
const self = (): SkillUser => ({ name: "me", home, path: "/usr/bin" });
const sudoFile = () => join(home, ".claude", "skills", "sudo-access", "SKILL.md");
const sshFile = () => join(home, ".claude", "skills", "ssh-access", "SKILL.md");
const deps = { run: noRun, isRoot: notRoot, log, dir: "sudo-access", content: SUDO_SKILL };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rc-sudo-skill-"));
  home = join(root, "home");
  mkdirSync(home);
  logged.length = 0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the text of the sudo skill", () => {
  test("it has the frontmatter and a managed line with the hash of the rest", () => {
    expect(SUDO_SKILL.startsWith("---\nname: sudo-access\ndescription: ")).toBe(true);
    const lines = SUDO_SKILL.split("\n");
    const index = lines.findIndex((line) => line.startsWith("<!-- managed by claude-rc-launcher sha256:"));
    const match = /^<!-- managed by claude-rc-launcher sha256:([0-9a-f]{64}) -->$/.exec(lines[index] ?? "");
    const rest = lines.filter((_line, at) => at !== index).join("\n");
    expect(match?.[1]).toBe(createHash("sha256").update(rest).digest("hex"));
    expect(SUDO_SKILL).not.toBe(SSH_SKILL);
  });

  test("it says to use claude-rc sudo and never plain sudo", () => {
    expect(SUDO_SKILL).toContain("claude-rc sudo");
    expect(SUDO_SKILL).toContain("--reason");
    expect(SUDO_SKILL).toContain("--runas");
    expect(SUDO_SKILL).toMatch(/never (run )?plain `sudo`/i);
    expect(SUDO_SKILL).toContain("bash -c");
    expect(SUDO_SKILL).toContain("waiting for approval: <link>");
    expect(SUDO_SKILL).toContain("4096");
  });

  test("it explains each message", () => {
    for (const message of [
      "sudo requests are off for this instance",
      "sudo requests are not set up on this node",
      "the owner refused",
      "the request expired",
      "the instance stopped sudo requests",
      "the node went offline",
      "the hub restarted",
      "the requester is gone",
      "no answer from the hub",
      "sudo approval is not set up on the hub",
      "the sign-in failed",
      "program not found",
      "the command is too long",
      "claude-rc sudo works only on Linux nodes",
    ])
      expect(SUDO_SKILL).toContain(message);
  });

  test("it has no semicolon and no em-dash in the prose", () => {
    expect(SUDO_SKILL).not.toContain("—");
    expect(SUDO_SKILL).not.toContain(";");
  });
});

describe("deploying the sudo skill", () => {
  test("it lands in sudo-access and leaves ssh-access alone", async () => {
    expect(await ensureSkill(self(), deps)).toBe("written");
    expect(readFileSync(sudoFile(), "utf8")).toBe(SUDO_SKILL);
    expect(existsSync(sshFile())).toBe(false);
  });

  test("an edited file stays", async () => {
    await ensureSkill(self(), deps);
    const edited = readFileSync(sudoFile(), "utf8") + "mine\n";
    writeFileSync(sudoFile(), edited);
    expect(await ensureSkill(self(), deps)).toBe("kept-foreign");
    expect(readFileSync(sudoFile(), "utf8")).toBe(edited);
    expect(logged.join("\n")).toContain("sudo skill for me");
  });

  test("the script path of a root node writes to sudo-access too", async () => {
    const realScript: Runner = (_cmd, args, opts) => {
      const at = args.indexOf("--");
      return bunRunner(args[at + 1] ?? "", args.slice(at + 2), {
        ...opts,
        env: { ...opts?.env, PATH: process.env.PATH ?? "" },
      });
    };

    const user: SkillUser = {
      name: "me",
      home,
      path: "/usr/bin",
      uid: 1000,
      gid: 1001,
      wrap: setprivWrap(1000, 1001, () => "/usr/bin/setpriv"),
    };
    expect(await ensureSkill(user, { ...deps, run: realScript })).toBe("written");
    expect(readFileSync(sudoFile(), "utf8")).toBe(SUDO_SKILL);
    expect(existsSync(sshFile())).toBe(false);
  });
});
