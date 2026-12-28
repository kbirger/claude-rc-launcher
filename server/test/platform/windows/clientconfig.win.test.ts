// These tests run the real `ssh.exe -G`, `icacls` and `ReplaceFileW` in a temporary folder, never in the real `.ssh`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../../src/config/parse";
import { checkWindowsConfig, windowsSshConfig } from "../../../src/platform/windows/wiring";
import { publicKeyBlob } from "../../../src/ssh/agentproto";
import type { TargetSummary } from "../../../src/ssh/node/SshBroker";

const REAL = process.platform === "win32";
const AGENT = "\\\\.\\pipe\\claude-rc-instance-test";
const HOST_KEY = `ssh-ed25519 ${Buffer.from(publicKeyBlob(new Uint8Array(32).fill(3))).toString("base64")}`;
const target: TargetSummary = {
  id: "nas",
  account: "root",
  address: "10.0.0.2",
  connect: { port: 2222, publicBlob: publicKeyBlob(new Uint8Array(32).fill(7)), hostKey: HOST_KEY },
};

let home: string;
let logs: string[];

const inSsh = (name: string) => join(home, ".ssh", name);
const icacls = (...args: string[]) => execFileSync("icacls.exe", args, { encoding: "utf8" });
const make = () =>
  windowsSshConfig({ serviceHome: home, stateDir: "C:\\state" } as unknown as Config, (line) => void logs.push(line));

beforeEach(() => {
  // The temporary folder of a CI runner has a `~` in its short name, which the node refuses in a config.
  home = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rc-win-config-"));
  // The folder of a runner can be open to all users, and a profile is not.
  if (REAL) icacls(home, "/inheritance:r", "/grant:r", `${process.env.USERNAME ?? ""}:(OI)(CI)F`);
  logs = [];
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!REAL)("the ssh config of a Windows node, with the real ssh.exe", () => {
  test("a session reaches the target by name and by address, and other shells and hosts see no change", async () => {
    await make().apply([target]);
    expect(logs).toEqual([]);
    const ask = async (destination: string, agent?: string) =>
      (await checkWindowsConfig(inSsh("config"), destination, agent)).stdout;

    for (const destination of ["nas", "root@10.0.0.2"]) {
      const found = await ask(destination, AGENT);
      expect(found).toContain("hostname 10.0.0.2\n");
      expect(found).toContain("port 2222\n");
      expect(await ask(destination)).not.toContain("port 2222\n");
    }

    expect(await ask("other", AGENT)).not.toContain("port 2222\n");
  });

  test("the config of the owner keeps its text and its access list", async () => {
    await make().apply([target]);
    rmSync(inSsh("config"));
    writeFileSync(inSsh("config"), "Host mine\r\n  Port 99\r\n");
    icacls(inSsh("config"), "/grant", "*S-1-5-18:F");
    const listOf = () => icacls(inSsh("config")).replaceAll(/\s+/g, " ");
    const before = listOf();
    await make().apply([target]);
    expect(logs).toEqual([]);
    const text = readFileSync(inSsh("config"), "utf8");
    expect(text).toMatch(/^Include [A-Za-z]:\/.*\/config\.claude-rc\nHost mine\r\n {2}Port 99\r\n$/);
    expect(listOf()).toBe(before);
  });

  test("a second run changes nothing, and an empty list removes the files of the node", async () => {
    const files = make();
    await files.apply([target]);
    const before = readFileSync(inSsh("config"), "utf8");
    await files.apply([target]);
    expect(readFileSync(inSsh("config"), "utf8")).toBe(before);
    await files.remove();
    expect(readdirSync(join(home, ".ssh"))).toEqual(["config"]);
    expect(logs).toEqual([]);
  });

  test("a config that all users can read is left alone, and the log has the line to add", async () => {
    await make().apply([target]);
    writeFileSync(inSsh("config"), "Host mine\n");
    icacls(inSsh("config.claude-rc"), "/grant", "*S-1-5-32-545:(M)");
    await make().apply([target]);
    expect(readFileSync(inSsh("config"), "utf8")).toBe("Host mine\n");
    expect(logs.join("\n")).toContain("by hand: Include ");
  });
});
