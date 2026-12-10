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

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const HUB = "server/src/sudo/hub/SudoService.ts";
const BROKER = "server/src/sudo/node/SudoBroker.ts";
const CONTROL = "server/src/platform/linux/LinuxSshControl.ts";
const WIRING = "server/src/platform/linux/LinuxSshControls.ts";
const CLI = "cli/src/sudocmd.ts";
const CLI_SOCKET = "cli/src/sshcmd.ts";

/**
 * Where each row of the message table comes from: the file that sends the text and the literal that it holds. A row
 * with no file comes from `sudo` itself. The table and this list must name the same rows, so a text that changes or
 * goes away fails this test.
 */
const MESSAGE_SOURCES: Record<string, [string, string][]> = {
  "waiting for approval: <link>": [[CLI, "waiting for approval: "]],
  "the owner refused": [[HUB, '"the owner refused"']],
  "the request expired": [[HUB, '"the request expired"']],
  "no answer from the hub": [[BROKER, '"no answer from the hub"']],
  "the hub connection was lost": [[BROKER, '"the hub connection was lost"']],
  "the hub restarted": [[HUB, '"the hub restarted"']],
  "the node went offline": [[HUB, '"the node went offline"']],
  "the node closed the connection": [[CLI_SOCKET, '"the node closed the connection"']],
  "cannot reach the SSH control socket <path>: <error>": [[CLI_SOCKET, "`cannot reach the SSH control socket ${"]],
  "sudo requests are off for this instance": [[CONTROL, '"sudo requests are off for this instance"']],
  "this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set. ...": [
    [CLI, '"this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set. '],
  ],
  "sudo requests are not set up on this node": [[CLI, '"sudo requests are not set up on this node"']],
  "this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user <name>": [
    [
      CLI,
      "`this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user ${",
    ],
  ],
  "sudo approval is not set up on the hub": [[HUB, '"sudo approval is not set up on the hub"']],
  "the request is not valid": [[HUB, '"the request is not valid"']],
  "the sign-in link could not be made": [[HUB, '"the sign-in link could not be made"']],
  "the link could not be sent to the node": [[HUB, '"the link could not be sent to the node"']],
  "the sign-in failed": [[HUB, '"the sign-in failed"']],
  "the node did not take the ticket": [[HUB, '"the node did not take the ticket"']],
  "the node sent a bad answer": [
    [CLI, '"the node sent a bad answer"'],
    [CLI_SOCKET, '"the node sent a bad answer"'],
  ],
  "the ticket does not match this request": [[CLI, '"the ticket does not match this request"']],
  "the instance stopped sudo requests": [
    [WIRING, '"the instance stopped sudo requests"'],
    [HUB, '"the instance stopped sudo requests"'],
  ],
  "claude-rc-elevate gave an answer that is not a request": [
    [CLI, '"claude-rc-elevate gave an answer that is not a request"'],
  ],
  "claude-rc-elevate: program not found: <name>": [
    ["elevate/main.go", '"claude-rc-elevate: "'],
    ["elevate/run.go", '"program not found: %s"'],
  ],
  "claude-rc-elevate: program: <path> can be written by a user other than root (...)": [
    ["elevate/paths.go", "can be written by a user other than root ("],
  ],
  "claude-rc-elevate: the command is too long: ...": [
    ["elevate/main.go", '"claude-rc-elevate: "'],
    ["elevate/request_linux.go", '"the command is too long: '],
  ],
  "cannot read the script <file>: ...": [
    [CLI, "`cannot read the script ${"],
    [CLI, "is not UTF-8 text`"],
    [CLI, "holds a NUL byte`"],
    [CLI, "is empty`"],
  ],
  "claude-rc-elevate: config: ...": [
    ["elevate/main.go", '"claude-rc-elevate: "'],
    ["elevate/config.go", '"config: %w"'],
  ],
  "claude-rc-elevate: ticket: ...": [
    ["elevate/main.go", '"claude-rc-elevate: "'],
    ["elevate/ticket.go", '"ticket: "'],
  ],
  "sudo: a password is required": [],
  "claude-rc sudo works only on Linux and Windows nodes": [
    [CLI, '"claude-rc sudo works only on Linux and Windows nodes"'],
  ],
};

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
    expect(SUDO_SKILL).toContain("5632");
    expect(SUDO_SKILL).not.toContain("4096");
  });

  test("it says to send a script with --script and never to run a script file as root", () => {
    expect(SUDO_SKILL).toContain("--script <file>");
    expect(SUDO_SKILL).toContain("Never ask to run a script file as root");
    expect(SUDO_SKILL).not.toContain("put it into a file");
    expect(SUDO_SKILL).not.toContain("run the file");
  });

  test("each row of the message table is a text that the code really sends, and no row is missing a source", () => {
    const section = SUDO_SKILL.slice(SUDO_SKILL.indexOf("## Messages"));
    const rows = section
      .split("\n")
      .filter((line) => line.startsWith("| `"))
      .map((line) => /^\| `([^`]+)`/.exec(line)?.[1] ?? "");
    expect(rows.sort()).toEqual(Object.keys(MESSAGE_SOURCES).sort());

    for (const [row, sources] of Object.entries(MESSAGE_SOURCES)) {
      for (const [file, literal] of sources) {
        const text = readFileSync(join(REPO, file), "utf8");
        if (!text.includes(literal)) throw new Error(`the row ${JSON.stringify(row)}: ${file} has no ${literal}`);
      }
    }
  });

  test("the requester is gone is not a row: it never reaches the session", () => {
    expect(SUDO_SKILL).not.toContain("the requester is gone");
  });

  test("it says that a refusal after the approval exits with 1 too", () => {
    expect(SUDO_SKILL).toMatch(/after the approval[^\n]*exit code is 1|exit code is 1[^\n]*after the approval/);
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
