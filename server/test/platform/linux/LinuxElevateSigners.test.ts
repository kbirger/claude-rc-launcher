import { describe, expect, test } from "bun:test";
import { LinuxElevateSigners } from "../../../src/platform/linux/LinuxElevateSigners";
import type { RunResult } from "../../../src/shared/runner";
import { ELEVATE_HELPER_PATH } from "../../../src/sudo";

function setup(answer: RunResult | Error, root = true) {
  const calls: { cmd: string; args: string[] }[] = [];

  const run = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });

    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };

  return { calls, signers: new LinuxElevateSigners({ run, isRoot: () => root }) };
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

  test("apply gives the trimmed stderr of a failing helper", async () => {
    const { signers } = setup({ code: 1, stdout: "", stderr: "ticket: expired\n" });

    expect(await signers.apply("t")).toEqual({ error: "ticket: expired" });
  });

  test("apply refuses an answer that is not applied or already", async () => {
    expect(await setup(ok("what\n")).signers.apply("t")).toEqual({ error: "the helper gave an unknown answer" });
  });

  test("apply says so when the service does not run as root, and runs nothing", async () => {
    const { calls, signers } = setup(ok("applied\n"), false);

    expect(await signers.apply("t")).toEqual({ error: "the node service does not run as root" });
    expect(calls).toEqual([]);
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
      node: "aihub",
      authentik: true,
      devices: [{ kid: "k1", name: "Phone", approver: "alice", fingerprint: "SHA256:abc" }],
    });
    expect(calls).toEqual([{ cmd: ELEVATE_HELPER_PATH, args: ["devices", "list"] }]);
  });

  test("list runs nothing and gives undefined when the service does not run as root", async () => {
    const { calls, signers } = setup(ok('{"authentik":true,"devices":[]}'), false);

    expect(await signers.list()).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("list gives undefined when the helper fails, is missing or answers garbage", async () => {
    expect(await setup({ code: 127, stdout: "", stderr: "not found" }).signers.list()).toBeUndefined();
    expect(await setup(new Error("boom")).signers.list()).toBeUndefined();
    expect(await setup(ok("not json")).signers.list()).toBeUndefined();
    expect(await setup(ok('{"authentik":true}')).signers.list()).toBeUndefined();
    // A helper from before the node name is in the list: the hub cannot name the node in a change.
    expect(await setup(ok('{"authentik":true,"devices":[]}')).signers.list()).toBeUndefined();
    expect(await setup(ok('{"node":"","authentik":true,"devices":[]}')).signers.list()).toBeUndefined();
  });
});
