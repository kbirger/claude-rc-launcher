import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExitError } from "../src/creds";
import { askControlTwice } from "../src/sshcmd";
import { sudoCommand } from "../src/sudocmd";
import type { SudoDeps } from "../src/sudocmd";

const HELPER = "/usr/local/libexec/claude-rc-elevate";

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

  const deps: SudoDeps = {
    environ: { CLAUDE_RC_SSH_CONTROL: "/tmp/control.sock" },
    platform: "linux",
    runHelper: (argv) => {
      helperCalls.push(argv);

      return Promise.resolve({ code: 0, stdout: "abc_DEF-123\n", stderr: "" });
    },
    askControl: async (control, message, onLink) => {
      controlCalls.push({ control, message });
      onLink("https://hub.example/sudo/open/1");
      events.push("link");
      await Promise.resolve();
      events.push("token");

      return { ok: true, token: "the-token" };
    },
    runSudo: (argv) => {
      sudoCalls.push(argv);
      events.push("run");

      return Promise.resolve(7);
    },
    out: (line) => outLines.push(line),
    err: (line) => {
      errLines.push(line);
      events.push(`err:${line}`);
    },
    ...overrides,
  };

  return { deps, outLines, errLines, events, helperCalls, controlCalls, sudoCalls };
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

  test("another platform than Linux is refused", async () => {
    const ctx = setup({ platform: "win32" });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["claude-rc sudo works only on Linux nodes"]);
    expect(ctx.helperCalls).toEqual([]);
  });

  test("without the control socket the requests are off", async () => {
    const ctx = setup({ environ: {} });
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(1);
    expect(ctx.errLines).toEqual(["sudo requests are off for this instance"]);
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
    expect(ctx.events).toEqual(["err:waiting for approval: https://hub.example/sudo/open/1", "link", "token", "run"]);
  });

  test("runs sudo -n with the token as one argument and returns the exit code", async () => {
    const ctx = setup();
    expect(await sudoCommand(["--", "ls"], ctx.deps)).toBe(7);
    expect(ctx.sudoCalls).toEqual([["-n", HELPER, "run", "the-token"]]);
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
