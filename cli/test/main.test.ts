import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERSION } from "../../server/src/shared/version";
import { LOGIN_MESSAGE, saveCreds } from "../src/creds";
import type { Credentials } from "../src/creds";
import { main, USAGE } from "../src/index";
import type { Env } from "../src/index";
import type { Sys } from "../src/nodesetup";
import { SSH_OFF_MESSAGE } from "../src/sshcmd";
import { SSH_TARGET_PROVISIONER_USAGE, SSH_TARGET_UPDATE_USAGE, SSH_TARGET_USAGE } from "../src/sshtarget";

const HUB = "https://hub.example";

interface Call {
  method: string;
  url: string;
  body: string;
}

function credentials(hub = HUB): Credentials {
  return {
    hub,
    issuer: "https://issuer.example",
    clientId: "c",
    tokenEndpoint: "https://issuer.example/token",
    idToken: "tok",
    refreshToken: "r",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
}

/** A system that is not Linux: the node commands stop at their first check. */
function otherSystem(): Sys {
  const unused = () => {
    throw new Error("not used");
  };

  return {
    platform: "freebsd",
    arch: "x64",
    execPath: "/opt/other/bun",
    isRoot: () => false,
    hasCommand: () => false,
    localAddresses: () => [],
    exists: () => false,
    run: unused,
    sudo: unused,
    readFile: unused,
    writeTemp: unused,
    removeTemp: unused,
    fetch: Object.assign(unused, { preconnect: () => {} }),
    sleep: async () => {},
    now: () => 0,
  };
}

interface RigOptions {
  signedIn?: boolean;
  environ?: Record<string, string | undefined>;
  answer?: unknown;
  /** The answer for one URL. Without it, every call gets `answer`. */
  respond?: (url: string) => Response;
}

function rig(options: RigOptions = {}) {
  const credsFile = path.join(mkdtempSync(path.join(os.tmpdir(), "rc-main-")), "credentials.json");
  if (options.signedIn !== false) saveCreds(credsFile, credentials());
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];

  const hubFetch = (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
    calls.push({ method: init?.method ?? "GET", url, body: typeof init?.body === "string" ? init.body : "" });
    return Promise.resolve(options.respond ? options.respond(url) : Response.json(options.answer ?? {}));
  };

  const env: Env = {
    credsFile,
    open: async () => {},
    readLine: () => Promise.resolve(""),
    sleep: async () => {},
    sys: otherSystem(),
    fetch: Object.assign(hubFetch, { preconnect: () => {} }),
    ...(options.environ ? { environ: options.environ } : {}),
  };
  const run = async (...argv: string[]) => ({
    code: await main(argv, { out: (line) => out.push(line), err: (line) => err.push(line) }, env),
    out,
    err,
    calls,
  });
  return { run, credsFile };
}

test("main needs an environment, so that no caller gets the real machine by default", () => {
  const io = { out: () => {}, err: () => {} };
  // Never called: the type check is the test.
  // @ts-expect-error main has no default environment
  const call = () => main(["node", "sshd", "install"], io);
  expect(call).toBeDefined();
});

describe("main: help and version", () => {
  test("--version prints the version and needs no login", async () => {
    const result = await rig({ signedIn: false }).run("--version");
    expect(result).toMatchObject({ code: 0, out: [`claude-rc ${VERSION}`], err: [] });
  });

  test("--help prints the usage", async () => {
    const result = await rig({ signedIn: false }).run("hosts", "--help");
    expect(result).toMatchObject({ code: 0, out: [USAGE], err: [] });
  });

  test("no command prints the usage", async () => {
    const result = await rig({ signedIn: false }).run();
    expect(result).toMatchObject({ code: 0, out: [USAGE], err: [] });
  });

  test("a bad flag exits 1 with the parser text", async () => {
    const result = await rig({ signedIn: false }).run("hosts", "--bogus");
    expect(result.code).toBe(1);
    expect(result.err).toHaveLength(1);
    expect(result.err[0]).toContain("--bogus");
  });

  test("an unknown command exits 1 and names the whole command", async () => {
    const result = await rig({ signedIn: false }).run("frobnicate", "now");
    expect(result).toMatchObject({ code: 1, err: ['unknown command "frobnicate now". Run "claude-rc --help"'] });
  });
});

describe("main: login and logout", () => {
  test("logout without a saved login still prints signed out", async () => {
    const result = await rig({ signedIn: false }).run("logout");
    expect(result).toMatchObject({ code: 0, out: ["signed out"] });
  });

  test("logout deletes the saved login", async () => {
    const harness = rig();
    const result = await harness.run("logout");
    expect(result.out).toEqual(["signed out"]);
    expect(existsSync(harness.credsFile)).toBe(false);
  });

  test("login without --hub and without a saved login is refused", async () => {
    const result = await rig({ signedIn: false }).run("login");
    expect(result).toMatchObject({ code: 1, err: ["--hub <url> is required for the first login"] });
  });

  test("login asks the hub for its configuration first", async () => {
    const harness = rig({ signedIn: false });
    const result = await harness.run("login", "--hub", HUB, "--no-browser");
    expect(result.calls[0]?.url).toBe(`${HUB}/cli/config`);
    expect(result.code).toBe(1);
  });

  test("login without --hub uses the hub of the saved login", async () => {
    const result = await rig().run("login");
    expect(result.calls[0]?.url).toBe(`${HUB}/cli/config`);
  });

  test("login at a hub without login saves the hub only, after the hub admits this machine", async () => {
    const plain = "http://100.101.102.103:8080";
    const harness = rig({
      signedIn: false,
      respond: (url) =>
        url.endsWith("/cli/config") ? Response.json({ login: "trusted-network" }) : Response.json({ role: "admin" }),
    });
    const result = await harness.run("login", "--hub", `${plain}/`, "--no-browser");
    expect(result.code).toBe(0);
    expect(result.out).toEqual([
      `signed in to ${plain} (the hub runs without login: it trusts this machine's address)`,
    ]);
    expect(result.calls.map((call) => call.url)).toEqual([`${plain}/cli/config`, `${plain}/cli/api/me`]);
    expect(JSON.parse(readFileSync(harness.credsFile, "utf8"))).toEqual({ hub: plain, login: "trusted-network" });
  });

  test("login at a hub without login fails with the reason when the hub refuses this machine", async () => {
    const reason = "refused: the address 192.168.1.5 is not in user_auth.trusted_peers";
    const harness = rig({
      signedIn: false,
      respond: (url) =>
        url.endsWith("/cli/config")
          ? Response.json({ login: "trusted-network" })
          : Response.json({ error: reason }, { status: 403 }),
    });
    const result = await harness.run("login", "--hub", "http://box:8080");
    expect(result.code).toBe(1);
    expect(result.err).toEqual([`http://box:8080 runs without login, but it refused this machine: ${reason}`]);
    expect(existsSync(harness.credsFile)).toBe(false);
  });

  test("logout of a trusted network login deletes the file and calls nothing", async () => {
    const harness = rig({ signedIn: false });
    saveCreds(harness.credsFile, { hub: "http://box:8080", login: "trusted-network" });
    const result = await harness.run("logout");
    expect(result.out).toEqual(["signed out"]);
    expect(result.calls).toEqual([]);
    expect(existsSync(harness.credsFile)).toBe(false);
  });

  test("node setup with --hub and no login signs in first", async () => {
    const result = await rig({ signedIn: false }).run("node", "setup", "--hub", HUB, "--listen", "10.0.0.1");
    expect(result.calls[0]?.url).toBe(`${HUB}/cli/config`);
  });
});

describe("main: commands that need no login", () => {
  test("sudo runs without a login and prints its usage on a bad call", async () => {
    const result = await rig({ signedIn: false, environ: {} }).run("sudo");
    expect(result.code).not.toBe(0);
    expect(result.out.concat(result.err).join("\n")).toContain("usage: claude-rc sudo");
  });

  test("ssh with no word prints the ssh usage", async () => {
    const usage = "usage: claude-rc ssh targets | claude-rc ssh request <target> [--minutes <n>] [--reason <text>]";
    const result = await rig({ signedIn: false }).run("ssh");
    expect(result).toMatchObject({ code: 1, err: [usage] });
  });

  test("ssh targets with an extra word and ssh request without a target print the ssh usage", async () => {
    const usage = "usage: claude-rc ssh targets | claude-rc ssh request <target> [--minutes <n>] [--reason <text>]";
    expect((await rig({ signedIn: false }).run("ssh", "targets", "x")).err).toEqual([usage]);
    expect((await rig({ signedIn: false }).run("ssh", "request")).err).toEqual([usage]);
    expect((await rig({ signedIn: false }).run("ssh", "request", "a", "b")).err).toEqual([usage]);
    expect((await rig({ signedIn: false }).run("ssh", "bogus")).err).toEqual([usage]);
  });

  test("ssh targets without a control socket says that SSH is off", async () => {
    const result = await rig({ signedIn: false, environ: {} }).run("ssh", "targets");
    expect(result).toMatchObject({ code: 1, err: [SSH_OFF_MESSAGE] });
  });

  test("ssh targets with a control socket that does not exist names the socket", async () => {
    const control = path.join(os.tmpdir(), "rc-main-missing.sock");
    const result = await rig({ signedIn: false, environ: { CLAUDE_RC_SSH_CONTROL: control } }).run("ssh", "targets");
    expect(result.code).toBe(1);
    expect(result.err[0]).toStartWith(`cannot reach the SSH control socket ${control}: `);
  });

  test("ssh request refuses a bad --minutes before it connects", async () => {
    const environ = { CLAUDE_RC_SSH_CONTROL: path.join(os.tmpdir(), "rc-main-missing.sock") };

    for (const minutes of ["0", "1.5", "abc"]) {
      const result = await rig({ signedIn: false, environ }).run("ssh", "request", "box", "--minutes", minutes);
      expect(result).toMatchObject({ code: 1, err: ["--minutes must be a whole number of minutes"] });
    }
  });

  test("ssh request with a good --minutes reaches the control socket", async () => {
    const control = path.join(os.tmpdir(), "rc-main-missing.sock");
    const result = await rig({ signedIn: false, environ: { CLAUDE_RC_SSH_CONTROL: control } }).run(
      "ssh",
      "request",
      "box",
      "--minutes",
      "5",
    );
    expect(result.err[0]).toStartWith("cannot reach the SSH control socket");
  });

  test("update with a word after it names the unexpected argument", async () => {
    const usage = "usage: claude-rc update [--release <tag>] [--all-nodes | --node <id>[,<id>...]]";
    const one = await rig({ signedIn: false }).run("update", "now");
    expect(one.err).toEqual([`unexpected argument: now. ${usage}`]);
    const two = await rig({ signedIn: false }).run("update", "now", "later");
    expect(two.err).toEqual([`unexpected arguments: now later. ${usage}`]);
  });

  test("update refuses a flag that it does not take", async () => {
    const usage = "usage: claude-rc update [--release <tag>] [--all-nodes | --node <id>[,<id>...]]";
    const result = await rig({ signedIn: false }).run("update", "--name", "x");
    expect(result).toMatchObject({ code: 1, err: [`--name does not apply to update. ${usage}`] });
  });

  test("update with --hub but not through the hub refuses --hub", async () => {
    const result = await rig({ signedIn: false }).run("update", "--hub", HUB);
    expect(result.err[0]).toStartWith("--hub does not apply to update.");
  });

  test("update without --all-nodes or --node updates this binary and needs no login", async () => {
    const result = await rig({ signedIn: false }).run("update");
    expect(result).toMatchObject({
      code: 1,
      err: ["claude-rc update works on the installed binary only. This looks like a source run"],
    });
  });

  test("update --node checks the node list before it needs a login", async () => {
    const result = await rig({ signedIn: false }).run("update", "--node", "a,,b");
    expect(result.code).toBe(1);
    expect(result.err).not.toEqual([LOGIN_MESSAGE]);
  });

  test("update --all-nodes without a login exits 2", async () => {
    const result = await rig({ signedIn: false }).run("update", "--all-nodes");
    expect(result).toMatchObject({ code: 2, err: [LOGIN_MESSAGE] });
  });

  test("node update refuses a word after it", async () => {
    const usage = "usage: claude-rc node update [--binary <file>] [--release <tag>]";
    const one = await rig({ signedIn: false }).run("node", "update", "x");
    expect(one.err).toEqual([`unexpected argument: x. ${usage}`]);
    const two = await rig({ signedIn: false }).run("node", "update", "x", "y");
    expect(two.err).toEqual([`unexpected arguments: x y. ${usage}`]);
  });

  test("node update refuses a flag that it does not take", async () => {
    const usage = "usage: claude-rc node update [--binary <file>] [--release <tag>]";
    const result = await rig({ signedIn: false }).run("node", "update", "--name", "x");
    expect(result.err).toEqual([`--name does not apply to node update. ${usage}`]);
  });

  test("node update runs without a login", async () => {
    const result = await rig({ signedIn: false }).run("node", "update", "--release", "v1");
    expect(result.err).toEqual(["node update works on Linux with systemd only (this is freebsd)"]);
  });

  test("node sshd refuses every flag except --help", async () => {
    const result = await rig({ signedIn: false }).run("node", "sshd", "check", "--json");
    expect(result.code).toBe(1);
    expect(result.err[0]).toStartWith("--json does not apply to node sshd. usage: ");
  });

  test("node sshd without a word prints its usage and needs no login", async () => {
    const result = await rig({ signedIn: false }).run("node", "sshd");
    expect(result.code).toBe(2);
    expect(result.err).toEqual(["usage: claude-rc node sshd install|check|remove"]);
  });

  test("node roots refuses a flag that it does not take", async () => {
    const result = await rig({ signedIn: false }).run("node", "roots", "list", "--name", "x");
    expect(result.code).toBe(1);
    expect(result.err[0]).toStartWith("--name does not apply to node roots. usage: ");
  });

  test("node roots runs without a login", async () => {
    const result = await rig({ signedIn: false }).run("node", "roots", "list");
    expect(result.err).toEqual(["node roots works on Linux with systemd only (this is freebsd)"]);
  });

  test("node roots with a bad call prints its usage", async () => {
    const result = await rig({ signedIn: false }).run("node", "roots", "add");
    expect(result.code).toBe(1);
    expect(result.err[0]).toStartWith("usage: ");
  });
});

describe("main: the login check", () => {
  test("a command that needs the hub exits 2 without a login", async () => {
    for (const argv of [["hosts"], ["host", "remove", "a"], ["node", "config"], ["ssh", "target", "add", "x"]]) {
      const result = await rig({ signedIn: false }).run(...argv);
      expect(result).toMatchObject({ code: 2, err: [LOGIN_MESSAGE] });
    }
  });

  test("node setup without --hub and without a login exits 2", async () => {
    const result = await rig({ signedIn: false }).run("node", "setup", "--listen", "10.0.0.1");
    expect(result).toMatchObject({ code: 2, err: [LOGIN_MESSAGE] });
  });

  test("a --hub other than the saved hub is refused, and the slash at the end does not matter", async () => {
    const other = await rig().run("hosts", "--hub", "https://other.example");
    expect(other).toMatchObject({
      code: 1,
      err: [`the saved login is for ${HUB}. Run "claude-rc login --hub https://other.example" first`],
    });
    expect(other.calls).toEqual([]);
    const same = await rig({ answer: [] }).run("hosts", "--hub", `${HUB}//`, "--json");
    expect(same.code).toBe(0);
  });
});

describe("main: ssh target", () => {
  const all = `${SSH_TARGET_USAGE}\n${SSH_TARGET_UPDATE_USAGE}\n${SSH_TARGET_PROVISIONER_USAGE}`;

  test("a call that is not add, update or provisioner prints all three usages", async () => {
    for (const argv of [
      ["ssh", "target"],
      ["ssh", "target", "bogus", "x"],
      ["ssh", "target", "add"],
      ["ssh", "target", "add", "x", "y"],
    ]) {
      const result = await rig().run(...argv);
      expect(result).toMatchObject({ code: 1, err: [all] });
    }
  });

  test("ssh target update without exactly one id prints the update usage", async () => {
    for (const argv of [
      ["ssh", "target", "update"],
      ["ssh", "target", "update", "a", "b"],
    ]) {
      const result = await rig().run(...argv);
      expect(result).toMatchObject({ code: 1, err: [SSH_TARGET_UPDATE_USAGE] });
    }
  });

  test("ssh target provisioner without exactly one id prints the provisioner usage", async () => {
    for (const argv of [
      ["ssh", "target", "provisioner"],
      ["ssh", "target", "provisioner", "a", "b"],
    ]) {
      const result = await rig().run(...argv);
      expect(result).toMatchObject({ code: 1, err: [SSH_TARGET_PROVISIONER_USAGE] });
    }
  });

  test("ssh target update with an id goes to the update command", async () => {
    const result = await rig().run("ssh", "target", "update", "box");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("--node");
  });

  test("ssh target provisioner with an id goes to the provisioner command", async () => {
    const result = await rig().run("ssh", "target", "provisioner", "box");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("--identity");
  });

  test("ssh target add with an id goes to the add command", async () => {
    const result = await rig().run("ssh", "target", "add", "box");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("--type");
  });
});

describe("main: ssh slots", () => {
  const vault = {
    setUp: true,
    vaultVersion: 2,
    slots: [
      { id: "s1", type: "prf", name: "phone", addedAt: "2026-12-01T10:00:00Z", lastUsedAt: "2026-12-10T08:00:00Z" },
      { id: "s2", type: "passphrase", name: "laptop", addedAt: "2026-12-02T10:00:00Z" },
      { id: "s3", type: "device", name: "pixel", addedAt: "2026-12-03T10:00:00Z" },
    ],
  };

  test("it reads the status through the hub and prints one row per slot", async () => {
    const result = await rig({ answer: vault }).run("ssh", "slots");
    expect(result.code).toBe(0);
    expect(result.calls.at(0)?.url).toBe(`${HUB}/cli/api/ssh/status`);
    const lines = result.out.join("\n").split("\n");
    expect(lines.at(0)).toMatch(/^NAME\s+TYPE\s+ADDED\s+LAST USED$/);
    expect(lines.at(1)).toMatch(/^phone\s+passkey\s+2026-12-01\s+2026-12-10$/);
    expect(lines.at(2)).toMatch(/^laptop\s+passphrase\s+2026-12-02\s+never$/);
    expect(lines.at(3)).toMatch(/^pixel\s+phone app\s+2026-12-03\s+never$/);
  });

  test("a hub on keys.json says how to move to the vault", async () => {
    const result = await rig({ answer: { setUp: true, method: "prf" } }).run("ssh", "slots");
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain("one passkey");
    expect(result.out.join("\n")).toContain("Move them to the vault");
  });

  test("a hub without SSH access exits 1", async () => {
    const result = await rig({ answer: { setUp: false } }).run("ssh", "slots");
    expect(result).toMatchObject({ code: 1, err: ["SSH access is not set up on the hub"] });
  });

  test("an extra word prints the usage, and the command needs a login", async () => {
    expect(await rig().run("ssh", "slots", "x")).toMatchObject({ code: 1, err: ["usage: claude-rc ssh slots"] });
    expect(await rig({ signedIn: false }).run("ssh", "slots")).toMatchObject({ code: 2, err: [LOGIN_MESSAGE] });
  });
});

describe("main: update through the hub", () => {
  test("update --node goes through the hub with the saved login", async () => {
    const result = await rig({ answer: [] }).run("update", "--node", "alpha");
    expect(result.calls.length).toBeGreaterThan(0);
    expect(result.calls[0]?.url).toStartWith(HUB);
  });

  test("update --all-nodes asks the hub", async () => {
    const result = await rig({ answer: [] }).run("update", "--all-nodes");
    expect(result.calls.length).toBeGreaterThan(0);
  });

  test("update --node and --all-nodes together are refused before any call", async () => {
    const result = await rig().run("update", "--node", "a", "--all-nodes");
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
  });
});

describe("main: node", () => {
  test("a space after a comma in --names names the extra words", async () => {
    const one = await rig().run("node", "config", "extra");
    expect(one.err[0]).toStartWith("unexpected argument: extra. A space after a comma in --names splits it");
    const two = await rig().run("node", "config", "a", "b");
    expect(two.err[0]).toStartWith("unexpected arguments: a b. A space after a comma in --names splits it");
  });

  test("an unknown node word prints the node usage", async () => {
    const result = await rig().run("node", "frobnicate");
    expect(result.code).toBe(1);
    expect(result.err[0]).toStartWith("usage: claude-rc node config|setup --listen <address>");
    expect(result.err[0]).toEndWith("claude-rc node sshd install|check|remove");
    const bare = await rig().run("node");
    expect(bare.err).toEqual(result.err);
  });

  test("node config goes to the config command", async () => {
    const result = await rig().run("node", "config");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("--listen");
  });

  test("node setup goes to the setup command", async () => {
    const result = await rig().run("node", "setup");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("--listen");
  });
});

describe("main: host", () => {
  const usage =
    "usage: claude-rc host add <id> --url <https-url> ... | claude-rc host rename <id> <name> | claude-rc host remove <id>";

  test("a call that is not add, remove or rename prints the host usage", async () => {
    for (const argv of [["host"], ["host", "bogus", "a"], ["host", "add"], ["host", "rename", "a"]]) {
      const result = await rig().run(...argv);
      expect(result).toMatchObject({ code: 1, err: [usage] });
    }
  });

  test("host remove asks the hub to delete the host", async () => {
    const harness = rig();
    const result = await harness.run("host", "remove", "alpha");
    expect(result.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`DELETE ${HUB}/cli/api/hosts/alpha`]);
    expect(result.code).toBe(0);
  });

  test("host rename sends the new name", async () => {
    const result = await rig().run("host", "rename", "alpha", "Beta");
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatchObject({ method: "PATCH", url: `${HUB}/cli/api/hosts/alpha` });
    expect(result.calls[0]?.body).toContain("Beta");
  });

  test("host add without --url prints the add usage", async () => {
    const result = await rig().run("host", "add", "alpha");
    expect(result.code).toBe(1);
    expect(result.err[0]).toStartWith("usage: claude-rc host add <id> --url <https-url>");
  });
});

describe("main: instance commands", () => {
  test("a command of the hub goes to the hub with the id token", async () => {
    const result = await rig({ answer: [] }).run("hosts", "--json");
    expect(result.code).toBe(0);
    expect(result.calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${HUB}/cli/api/hosts`]);
  });

  test("a command with missing arguments prints its usage", async () => {
    const result = await rig().run("stop");
    expect(result.code).toBe(1);
    expect(result.err[0]).toStartWith("usage: ");
  });
});
