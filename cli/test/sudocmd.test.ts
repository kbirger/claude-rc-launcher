import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExitError } from "../src/creds";
import { askControlTwice } from "../src/sshcmd";
import { sudoCommand } from "../src/sudocmd";
import type { SudoDeps } from "../src/sudocmd";

const HELPER = "/usr/local/libexec/claude-rc-elevate";
const NONCE = "abc_DEF-123";

/** A token in the shape of a JWT: only the payload matters to the command, which never checks the signature. */
const tokenFor = (payload: unknown) =>
  `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.c2ln`;
const TOKEN = tokenFor({ nonce: NONCE, sub: "owner" });

const cleanups: (() => void)[] = [];
afterAll(() => {
  cleanups.forEach((cleanup) => {
    cleanup();
  });
});

function setup(overrides: Partial<SudoDeps> = {}) {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const events: string[] = [];
  const helperCalls: string[][] = [];
  const controlCalls: { control: string; message: Record<string, unknown> }[] = [];
  const sudoCalls: string[][] = [];
  const checks: string[] = [];

  const deps: SudoDeps = {
    environ: { CLAUDE_RC_SSH_CONTROL: "/tmp/control.sock" },
    platform: "linux",
    runHelper: (argv) => {
      helperCalls.push(argv);
      events.push("helper");

      return Promise.resolve({ code: 0, stdout: `${NONCE}\n`, stderr: "" });
    },
    canRunHelper: () => {
      checks.push("check");
      events.push("check");

      return Promise.resolve(true);
    },
    userName: () => "dev",
    askControl: async (control, message, onLink) => {
      controlCalls.push({ control, message });
      onLink("https://hub.example/sudo/open/1");
      events.push("link");
      await Promise.resolve();
      events.push("token");

      return { ok: true, token: TOKEN };
    },
    runSudo: (argv) => {
      sudoCalls.push(argv);
      events.push("run");

      return Promise.resolve(7);
    },
    readScript: (file) =>
      file === "/work/fix.sh"
        ? Promise.resolve(new TextEncoder().encode("set -euo pipefail\napt-get update\n"))
        : Promise.reject(new Error("ENOENT: no such file")),
    out: (line) => outLines.push(line),
    err: (line) => {
      errLines.push(line);
      events.push(`err:${line}`);
    },
    ...overrides,
  };

  return { deps, outLines, errLines, events, helperCalls, controlCalls, sudoCalls, checks };
}

describe("claude-rc sudo", () => {
  test("without -- prints the usage and exits 2", async () => {
    const ctx = setup();
    expect(await sudoCommand(["ls"], ctx.deps)).toBe(2);
    expect(ctx.errLines[0]).toStartWith("usage: claude-rc sudo");
    expect(ctx.helperCalls).toEqual([]);
  });

  test("an empty command after -- prints the usage and exits 2", async () => {
    const ctx = setup();
    expect(await sudoCommand(["--"], ctx.deps)).toBe(2);
    expect(ctx.errLines[0]).toStartWith("usage: claude-rc sudo");
  });

  test("an unknown flag prints the usage and exits 2", async () => {
    const ctx = setup();
    expect(await sudoCommand(["--bogus", "--", "ls"], ctx.deps)).toBe(2);
    expect(ctx.errLines[0]).toStartWith("usage: claude-rc sudo");
  });

  test("a platform other than Linux and Windows is refused", async () => {
    const ctx = setup({ platform: "darwin" });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["claude-rc sudo works only on Linux and Windows nodes"]);
    expect(ctx.helperCalls).toEqual([]);
  });

  test("without the control socket the message names the missing variable, not the instance setting", async () => {
    const ctx = setup({ environ: {} });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toHaveLength(1);
    expect(ctx.errLines[0]).toContain(
      "this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set",
    );
    expect(ctx.errLines[0]).not.toContain("are off for this instance");
    expect(ctx.helperCalls).toEqual([]);
  });

  test("a helper refusal reaches stderr and exits 1", async () => {
    const ctx = setup({
      runHelper: () => Promise.resolve({ code: 1, stdout: "", stderr: "claude-rc-elevate: program not found: nope\n" }),
    });
    expect(await sudoCommand(["--", "nope"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["claude-rc-elevate: program not found: nope"]);
    expect(ctx.controlCalls).toEqual([]);
  });

  test("a missing helper file gives the not set up text", async () => {
    const ctx = setup({ runHelper: () => Promise.reject(new Error("ENOENT")) });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["sudo requests are not set up on this node"]);
  });

  test("helper output that is not one base64url line is an error", async () => {
    for (const stdout of ["", "\n", "a b\n", "abc\ndef\n", "abc+/=\n"]) {
      const ctx = setup({ runHelper: () => Promise.resolve({ code: 0, stdout, stderr: "" }) });
      expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
      expect(ctx.errLines).toEqual(["claude-rc-elevate gave an answer that is not a request"]);
      expect(ctx.controlCalls).toEqual([]);
    }
  });

  test("passes the command, --runas and the reason on", async () => {
    const ctx = setup();
    await sudoCommand(["--reason", "fix it", "--runas", "bob", "--", "ls", "-la", "--x"], ctx.deps);
    expect(ctx.helperCalls).toEqual([[HELPER, "request", "--runas", "bob", "--", "ls", "-la", "--x"]]);
    expect(ctx.controlCalls).toEqual([
      { control: "/tmp/control.sock", message: { op: "sudo", nonce: "abc_DEF-123", reason: "fix it" } },
    ]);
  });

  test("sends no reason key when there is none", async () => {
    const ctx = setup();
    await sudoCommand(["--", "ls"], ctx.deps);
    expect(ctx.helperCalls).toEqual([[HELPER, "request", "--", "ls"]]);
    expect(ctx.controlCalls[0]?.message).toEqual({ op: "sudo", nonce: "abc_DEF-123" });
  });

  test("prints the link to stderr before the wait ends, and nothing to stdout", async () => {
    const ctx = setup();
    await sudoCommand(["--", "ls"], ctx.deps);
    expect(ctx.errLines).toEqual(["waiting for approval: https://hub.example/sudo/open/1"]);
    expect(ctx.outLines).toEqual([]);
    expect(ctx.events).toEqual([
      "helper",
      "check",
      "err:waiting for approval: https://hub.example/sudo/open/1",
      "link",
      "token",
      "run",
    ]);
  });

  test("runs sudo -n with the token as one argument and returns the exit code", async () => {
    const ctx = setup();
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(7);
    expect(ctx.sudoCalls).toEqual([["-n", HELPER, "run", TOKEN]]);
  });

  test("a user without the sudoers line is told before the request goes to the node", async () => {
    const ctx = setup({ canRunHelper: () => Promise.resolve(false), userName: () => "alice" });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual([
      "this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user alice",
    ]);
    expect(ctx.controlCalls).toEqual([]);
    expect(ctx.sudoCalls).toEqual([]);
  });

  test("the check runs only after the helper made the request", async () => {
    const ctx = setup({ runHelper: () => Promise.reject(new Error("ENOENT")) });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["sudo requests are not set up on this node"]);
    expect(ctx.checks).toEqual([]);
  });

  test("a ticket for another request is not run", async () => {
    for (const token of [
      tokenFor({ nonce: "another" }),
      tokenFor({ sub: "owner" }),
      tokenFor("text"),
      "not-a-token",
      "a.!!!.c",
      `a.${Buffer.from("not json").toString("base64url")}.c`,
    ]) {
      const ctx = setup({ askControl: () => Promise.resolve({ ok: true, token }) });
      expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
      expect(ctx.errLines).toEqual(["the ticket does not match this request"]);
      expect(ctx.sudoCalls).toEqual([]);
    }
  });

  test("a refusal from the node goes to stderr and exits 1", async () => {
    const ctx = setup({ askControl: () => Promise.reject(new ExitError("the owner refused", 1)) });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["the owner refused"]);
    expect(ctx.sudoCalls).toEqual([]);
  });

  test("an answer without a token is an error", async () => {
    const ctx = setup({ askControl: () => Promise.resolve({ ok: true }) });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["the node sent a bad answer"]);
    expect(ctx.sudoCalls).toEqual([]);
  });
});

describe("claude-rc sudo --script", () => {
  test("the whole script text becomes the argument of /bin/bash -c", async () => {
    const ctx = setup();
    expect(await sudoCommand(["--reason", "update", "--script", "/work/fix.sh"], ctx.deps)).toBe(7);
    expect(ctx.helperCalls[0]).toEqual([
      HELPER,
      "request",
      "--",
      "/bin/bash",
      "-c",
      "set -euo pipefail\napt-get update\n",
    ]);
    expect(ctx.sudoCalls).toEqual([["-n", HELPER, "run", TOKEN]]);
  });

  test("--script with -- or without a file is a usage error", async () => {
    for (const args of [
      ["--script", "/work/fix.sh", "--", "/usr/bin/id"],
      ["--script"],
      ["--script", "/work/fix.sh", "extra"],
    ]) {
      const ctx = setup();
      expect(await sudoCommand(args, ctx.deps)).toBe(2);
      expect(ctx.errLines[0]).toContain("--script <file>");
      expect(ctx.helperCalls).toEqual([]);
    }
  });

  test("a script that cannot be used stops before anything goes to the node", async () => {
    const bytes = (data: number[]) => () => Promise.resolve(new Uint8Array(data));
    const cases: [Partial<SudoDeps>, string][] = [
      [{}, "cannot read the script /work/missing.sh: ENOENT"],
      [{ readScript: bytes([0x65, 0xff, 0x0a]) }, "the script /work/missing.sh is not UTF-8 text"],
      [{ readScript: bytes([0x65, 0x00, 0x0a]) }, "the script /work/missing.sh holds a NUL byte"],
      [{ readScript: bytes([0x20, 0x0a]) }, "the script /work/missing.sh is empty"],
    ];

    for (const [overrides, message] of cases) {
      const ctx = setup(overrides);
      expect(await sudoCommand(["--script", "/work/missing.sh"], ctx.deps)).toBe(1);
      expect(ctx.errLines.join("\n")).toContain(message);
      expect(ctx.helperCalls).toEqual([]);
      expect(ctx.controlCalls).toEqual([]);
    }
  });
});

describe("claude-rc sudo on Windows", () => {
  const WINDOWS_HELPER = String.raw`C:\Program Files\claude-rc\claude-rc-elevate.exe`;

  /** The fake deps of a Windows node: `runElevated` records the ticket and returns 5. */
  function windowsSetup(overrides: Partial<SudoDeps> = {}) {
    const elevated: string[] = [];
    const ctx = setup({
      platform: "win32",
      elevateHelper: WINDOWS_HELPER,
      environ: { CLAUDE_RC_SSH_CONTROL: String.raw`\\.\pipe\claude-rc-ssh-control`, CLAUDE_RC_SSH_TOKEN: "t" },
      runElevated: (token) => {
        elevated.push(token);
        return Promise.resolve(5);
      },
      ...overrides,
    });
    return { ...ctx, elevated };
  }

  test("the flow asks the helper and the node, then runs the ticket through the elevate service", async () => {
    const ctx = windowsSetup();
    expect(await sudoCommand(["--reason", "fix", "--", "net", "stop", "spooler"], ctx.deps)).toBe(5);
    expect(ctx.checks).toEqual(["check"]);
    expect(ctx.helperCalls).toEqual([[WINDOWS_HELPER, "request", "--", "net", "stop", "spooler"]]);
    expect(ctx.controlCalls).toEqual([
      {
        control: String.raw`\\.\pipe\claude-rc-ssh-control`,
        message: { op: "sudo", nonce: NONCE, reason: "fix" },
      },
    ]);
    expect(ctx.elevated).toEqual([TOKEN]);
    expect(ctx.sudoCalls).toEqual([]);
  });

  test("the service check comes before any request", async () => {
    const ctx = windowsSetup({ canRunHelper: () => Promise.resolve(false) });
    expect(await sudoCommand(["--", "net", "stop", "spooler"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["sudo requests are not set up on this node"]);
    expect(ctx.helperCalls).toEqual([]);
    expect(ctx.controlCalls).toEqual([]);
  });

  test("--script and --runas are refused with exit 2", async () => {
    for (const args of [
      ["--script", "/work/fix.sh"],
      ["--runas", "Administrator", "--", "whoami"],
    ]) {
      const ctx = windowsSetup();
      expect(await sudoCommand(args, ctx.deps)).toBe(2);
      expect(ctx.errLines.join("\n")).toContain("not supported on Windows");
      expect(ctx.helperCalls).toEqual([]);
      expect(ctx.controlCalls).toEqual([]);
    }
  });

  test("a stopped wait for the owner runs nothing", async () => {
    const ctx = windowsSetup({
      askControl: () => Promise.reject(new ExitError("the node closed the connection", 1)),
    });
    expect(await sudoCommand(["--", "whoami"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["the node closed the connection"]);
    expect(ctx.elevated).toEqual([]);
  });

  test("a ticket for another request is not run", async () => {
    const ctx = windowsSetup({ askControl: () => Promise.resolve({ ok: true, token: tokenFor({ nonce: "other" }) }) });
    expect(await sudoCommand(["--", "whoami"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["the ticket does not match this request"]);
    expect(ctx.elevated).toEqual([]);
  });
});

describe("askControlTwice", () => {
  /** A fake node that writes `lines` after the request and then, if `close`, ends the connection. */
  function node(lines: unknown[], close: boolean) {
    const folder = mkdtempSync(path.join(os.tmpdir(), "rc-sudocmd-"));
    const control = path.join(folder, "control.sock");
    const listener = Bun.listen({
      unix: control,
      socket: {
        data: (socket) => {
          for (const line of lines) socket.write(`${JSON.stringify(line)}\n`);
          if (close) socket.end();
        },
      },
    });
    cleanups.push(() => {
      listener.stop(true);
      rmSync(folder, { recursive: true, force: true });
    });

    return control;
  }

  /** The text of the error that the call ends with, or `none`. */
  async function failure(control: string, firsts: unknown[]): Promise<string> {
    try {
      await askControlTwice(control, { op: "sudo" }, (first) => {
        firsts.push(first);
      });

      return "none";
    } catch (error) {
      return (error as Error).message;
    }
  }

  test("with a token, it sends the token in the line (the Windows pipe) and returns the second line", async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "rc-sudopipe-"));
    const control = path.join(folder, "pipe.sock");
    const received: string[] = [];
    const listener = Bun.listen({
      unix: control,
      socket: {
        data: (socket, chunk) => {
          received.push(Buffer.from(chunk).toString("utf8"));
          socket.write(`${JSON.stringify({ ok: true, link: "https://x/1" })}\n`);
          socket.write(`${JSON.stringify({ ok: true, token: "tok" })}\n`);
          socket.end();
        },
      },
    });
    cleanups.push(() => {
      listener.stop(true);
      rmSync(folder, { recursive: true, force: true });
    });
    const firsts: unknown[] = [];

    const answer = await askControlTwice(
      control,
      { op: "sudo", nonce: "n1" },
      (first) => {
        firsts.push(first);
      },
      "secret",
    );
    expect(JSON.parse(received.join(""))).toEqual({ op: "sudo", nonce: "n1", token: "secret" });
    expect(firsts).toEqual([{ ok: true, link: "https://x/1" }]);
    expect(answer).toEqual({ ok: true, token: "tok" });
  });

  test("gives the first line to onFirst and returns the second", async () => {
    const control = node(
      [
        { ok: true, link: "https://x/1" },
        { ok: true, token: "tok" },
      ],
      true,
    );
    const firsts: unknown[] = [];

    const answer = await askControlTwice(control, { op: "sudo" }, (first) => {
      firsts.push(first);
    });
    expect(firsts).toEqual([{ ok: true, link: "https://x/1" }]);
    expect(answer).toEqual({ ok: true, token: "tok" });
  });

  test("a refusal in the first line is the error text", async () => {
    const control = node([{ ok: false, error: "sudo requests are off for this instance" }], false);
    const firsts: unknown[] = [];
    expect(await failure(control, firsts)).toBe("sudo requests are off for this instance");
    expect(firsts).toEqual([]);
  });

  test("a refusal in the second line is the error text", async () => {
    const control = node(
      [
        { ok: true, link: "l" },
        { ok: false, error: "the owner refused" },
      ],
      true,
    );
    expect(await failure(control, [])).toBe("the owner refused");
  });

  test("a close without a final line is an error", async () => {
    const control = node([{ ok: true, link: "l" }], true);
    expect(await failure(control, [])).toBe("the node closed the connection");
  });
});
