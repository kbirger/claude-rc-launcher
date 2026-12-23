import { describe, expect, test } from "bun:test";
import { LinuxElevateSigners } from "../../../src/platform/linux/LinuxElevateSigners";
import type { RunResult } from "../../../src/shared/runner";
import { ELEVATE_CONFIG_PATH, ELEVATE_HELPER_PATH } from "../../../src/sudo";

function setup(answer: RunResult | Error, options: { root?: boolean; missing?: string[] } = {}) {
  const calls: { cmd: string; args: string[] }[] = [];

  const run = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });

    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };

  const missing = new Set(options.missing ?? []);
  const parts = { run, isRoot: () => options.root ?? true, exists: (path: string) => !missing.has(path) };

  return { calls, signers: new LinuxElevateSigners(parts) };
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });

describe("LinuxElevateSigners", () => {
  test("apply runs the helper with the ticket as one argument", async () => {
    const { calls, signers } = setup(ok("applied\n"));

    expect(await signers.apply("a.b.c")).toEqual({ result: "applied" });
    expect(calls).toEqual([{ cmd: ELEVATE_HELPER_PATH, args: ["devices", "apply", "a.b.c"] }]);
  });

  test("apply reads already", async () => {
    expect(await setup(ok("already\n")).signers.apply("t")).toEqual({ result: "already" });
  });

  test("apply gives the trimmed stderr of a failing helper, which the hub tries again", async () => {
    const { signers } = setup({ code: 1, stdout: "", stderr: "elevate.json is locked\n" });

    expect(await signers.apply("t")).toEqual({ error: "elevate.json is locked" });
  });

  test("apply marks a final refusal of the helper (exit 3)", async () => {
    const { signers } = setup({ code: 3, stdout: "", stderr: "claude-rc-elevate: ticket: request is expired\n" });

    expect(await signers.apply("t")).toEqual({ error: "claude-rc-elevate: ticket: request is expired", refused: true });
  });

  test("apply refuses an answer that is not applied or already", async () => {
    expect(await setup(ok("what\n")).signers.apply("t")).toEqual({ error: "the helper gave an unknown answer" });
  });

  test("a node that is not root runs apply through sudo -n", async () => {
    const { calls, signers } = setup(ok("applied\n"), { root: false });

    expect(await signers.apply("a.b.c")).toEqual({ result: "applied" });
    expect(calls).toEqual([{ cmd: "sudo", args: ["-n", ELEVATE_HELPER_PATH, "devices", "apply", "a.b.c"] }]);
  });

  test("without the sudoers line, apply names the command that adds it", async () => {
    const noLine = { code: 1, stdout: "", stderr: "sudo: a password is required\n" };
    const outcome = await setup(noLine, { root: false }).signers.apply("t");

    expect("error" in outcome && outcome.error).toContain("elevate install --service-user");
  });

  test("a root node never adds the sudoers hint", async () => {
    const outcome = await setup({ code: 1, stdout: "", stderr: "a password is required\n" }).signers.apply("t");

    expect(outcome).toEqual({ error: "a password is required" });
  });

  test("apply gives a runner failure as an error", async () => {
    expect(await setup(new Error("boom")).signers.apply("t")).toEqual({ error: "boom" });
  });

  test("list parses the JSON line and drops the issuer", async () => {
    const line = JSON.stringify({
      node: "aihub",
      authentik: true,
      issuer: "https://auth.example",
      devices: [{ kid: "k1", name: "Phone", approver: "alice", fingerprint: "SHA256:abc" }],
    });
    const { calls, signers } = setup(ok(`${line}\n`));

    expect(await signers.list()).toEqual({
      kind: "signers",
      list: {
        node: "aihub",
        authentik: true,
        devices: [{ kid: "k1", name: "Phone", approver: "alice", fingerprint: "SHA256:abc" }],
      },
    });
    expect(calls).toEqual([{ cmd: ELEVATE_HELPER_PATH, args: ["devices", "list"] }]);
  });

  test("a node that is not root runs list through sudo -n", async () => {
    const line = JSON.stringify({ node: "kirhub", authentik: true, devices: [] });
    const { calls, signers } = setup(ok(`${line}\n`), { root: false });

    expect((await signers.list()).kind).toBe("signers");
    expect(calls).toEqual([{ cmd: "sudo", args: ["-n", ELEVATE_HELPER_PATH, "devices", "list"] }]);
  });

  test("without the sudoers line, list gives none with the command that adds it", async () => {
    const noLine = { code: 1, stdout: "", stderr: "sudo: a password is required\n" };
    const listing = await setup(noLine, { root: false }).signers.list();

    expect(listing.kind).toBe("none");
    expect("reason" in listing && listing.reason).toContain("elevate install --service-user");
  });

  test("list gives none, and runs nothing, when the helper or its config is missing", async () => {
    for (const missing of [ELEVATE_HELPER_PATH, ELEVATE_CONFIG_PATH]) {
      const { calls, signers } = setup(ok(""), { missing: [missing] });

      expect((await signers.list()).kind).toBe("none");
      expect(calls).toEqual([]);
    }
  });

  test("list gives none for a helper from before the device signers", async () => {
    // A helper without the devices mode prints its usage with exit 2.
    expect((await setup({ code: 2, stdout: "", stderr: "usage" }).signers.list()).kind).toBe("none");
    // A helper from before the node name is in the list: the hub cannot name the node in a change.
    expect((await setup(ok('{"authentik":true,"devices":[]}')).signers.list()).kind).toBe("none");
    expect((await setup(ok('{"node":"","authentik":true,"devices":[]}')).signers.list()).kind).toBe("none");
  });

  test("list gives unavailable when the helper cannot answer now", async () => {
    const locked = await setup({ code: 1, stdout: "", stderr: "cannot lock the config\n" }).signers.list();

    expect(locked).toEqual({ kind: "unavailable", reason: "cannot lock the config" });
    expect((await setup({ code: 137, stdout: "", stderr: "", timedOut: true }).signers.list()).kind).toBe(
      "unavailable",
    );
    expect((await setup({ code: 127, stdout: "", stderr: "EAGAIN" }).signers.list()).kind).toBe("unavailable");
    expect((await setup(new Error("boom")).signers.list()).kind).toBe("unavailable");
    expect((await setup(ok("not json")).signers.list()).kind).toBe("unavailable");
  });
});
