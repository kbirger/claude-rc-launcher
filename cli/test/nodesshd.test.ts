import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DROPIN_PATH, SshdDropin } from "../../server/src/ssh/node/SshdDropin";
import { FakeSshd } from "../../server/test/ssh/node/fakesshd";
import { ExitError } from "../src/creds";
import { main } from "../src/index";
import type { Env } from "../src/index";
import { nodeSshd } from "../src/nodesshd";
import { rejectionOf } from "./support";

const NEW_LIST = ".ssh/authorized_keys .ssh/authorized_keys.claude-rc";

function harness(fake = new FakeSshd()) {
  const out: string[] = [];
  const err: string[] = [];
  const dropin = new SshdDropin(fake, { command: "claude-rc node sshd" });
  const call = (...args: string[]) =>
    nodeSshd({ args, out: (line) => out.push(line), err: (line) => err.push(line), dropin, platform: "linux" });
  return { fake, dropin, out, err, call };
}

describe("nodeSshd", () => {
  test("without a drop-in a known word is refused and a wrong word gets the usage", async () => {
    const err: string[] = [];
    const call = (word: string) =>
      nodeSshd({ args: [word], out: () => {}, err: (line) => err.push(line), dropin: undefined, platform: "linux" });

    for (const word of ["install", "check", "remove"]) {
      const refused = await rejectionOf(call(word), ExitError);
      expect([refused.code, refused.message]).toEqual([1, "node sshd has no sshd to work on"]);
    }

    expect(err).toEqual([]);
    expect((await rejectionOf(call("bogus"), ExitError)).code).toBe(2);
    expect(err).toEqual(["usage: claude-rc node sshd install|check|remove"]);
  });

  test("node sshd install prints the result", async () => {
    const fake = new FakeSshd();
    fake.baseList = [".ssh/authorized_keys"];
    const rig = harness(fake);
    await rig.call("install");
    expect(rig.out).toEqual([`installed ${DROPIN_PATH}: AuthorizedKeysFile ${NEW_LIST}`, "sshd was reloaded."]);
    expect(rig.err).toEqual([]);
  });

  test("node sshd as a user that is not root fails and names sudo claude-rc node sshd install", async () => {
    const fake = new FakeSshd();
    fake.root = false;
    const rig = harness(fake);
    const error = await rejectionOf(rig.call("install"), ExitError);
    expect(error.code).toBe(1);
    expect(rig.err).toEqual(["the sshd drop-in needs root. Run: sudo claude-rc node sshd install"]);
  });

  test("node sshd check exits 1 when sshd does not read the file", async () => {
    const rig = harness();
    const error = await rejectionOf(rig.call("check"), ExitError);
    expect(error.code).toBe(1);
    expect(rig.out).toEqual([
      "sshd does not read .ssh/authorized_keys.claude-rc. Run: sudo claude-rc node sshd install",
    ]);
  });

  test("node sshd with an unknown word prints the usage", async () => {
    for (const args of [["bogus"], [], ["install", "extra"]]) {
      const rig = harness();
      const error = await rejectionOf(rig.call(...args), ExitError);
      expect(error.code).toBe(2);
      expect(rig.err).toEqual(["usage: claude-rc node sshd install|check|remove"]);
      expect(rig.fake.calls).toEqual([]);
    }
  });

  test("node sshd on another platform says Linux only", async () => {
    const rig = harness();
    const error = await rejectionOf(
      nodeSshd({
        args: ["check"],
        out: () => {},
        err: (line) => rig.err.push(line),
        dropin: rig.dropin,
        platform: "win32",
      }),
      ExitError,
    );
    expect(error.code).toBe(1);
    expect(rig.err).toEqual(["the sshd drop-in works on Linux only"]);
  });
});

describe("claude-rc node sshd", () => {
  function run(fake: FakeSshd) {
    const credsFile = path.join(mkdtempSync(path.join(os.tmpdir(), "rc-sshd-")), "none.json");
    const env: Env = {
      credsFile,
      open: () => Promise.resolve(),
      readLine: () => Promise.resolve(""),
      sshdDropin: new SshdDropin(fake, { command: "claude-rc node sshd" }),
    };
    const out: string[] = [];
    const err: string[] = [];
    return async (...argv: string[]) => ({
      code: await main(argv, { out: (line) => out.push(line), err: (line) => err.push(line) }, env),
      out,
      err,
    });
  }

  test.skipIf(process.platform !== "linux")("node sshd runs without a login", async () => {
    const fake = new FakeSshd();
    fake.baseList = [".ssh/authorized_keys", ".ssh/authorized_keys.claude-rc"];
    const result = await run(fake)("node", "sshd", "check");
    expect(result).toEqual({
      code: 0,
      out: [`sshd reads .ssh/authorized_keys.claude-rc (AuthorizedKeysFile ${NEW_LIST})`],
      err: [],
    });
  });

  test.skipIf(process.platform !== "linux")("a failed check prints its line once and exits 1", async () => {
    const result = await run(new FakeSshd())("node", "sshd", "check");
    expect(result.code).toBe(1);
    expect(result.err).toEqual([]);
    expect(result.out).toHaveLength(1);
  });

  test("node sshd refuses a flag that does not apply", async () => {
    const result = await run(new FakeSshd())("node", "sshd", "check", "--config", "x");
    expect(result.code).toBe(1);
    expect(result.err[0]).toContain("--config does not apply to node sshd");
  });

  test("node sshd refuses --json, because its output is plain text only", async () => {
    const fake = new FakeSshd();
    const result = await run(fake)("node", "sshd", "check", "--json");
    expect(result.code).toBe(1);
    expect(result.err[0]).toContain("--json does not apply to node sshd");
    expect(fake.calls).toEqual([]);
  });
});
