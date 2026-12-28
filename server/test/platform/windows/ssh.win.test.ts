import type { MiddlewareHandler } from "hono";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sshRequest, sshTargets } from "../../../../cli/src/sshcmd";
import { onError } from "../../../src/app";
import type { Config } from "../../../src/config/parse";
import { sshGrantRouter } from "../../../src/dependency-injection/sshnode";
import type { NodeEvent } from "../../../src/hosts/NodeStreamState";
import type { Instance, Instances } from "../../../src/instances/types";
import { currentUserSid, sshPipes } from "../../../src/platform/windows/pipe";
import { createWindowsSsh } from "../../../src/platform/windows/ssh";
import type { WinSshParts } from "../../../src/platform/windows/ssh";
import type { SshClientCheck } from "../../../src/platform/windows/sshclient";
import { runIcacls } from "../../../src/platform/windows/sshfiles";
import { WinSshBridge } from "../../../src/platform/windows/WinSshBridge";
import { HttpError } from "../../../src/shared/HttpError";
import type { AgentTransport, ConnectionHandler, RawConnection } from "../../../src/ssh/node/agenttransport";
import type { ScriptRunner } from "../../../src/ssh/node/commands";
import { GrantAgent } from "../../../src/ssh/node/GrantAgent";
import { InstanceAgent } from "../../../src/ssh/node/InstanceAgent";
import { SshdDropin } from "../../../src/ssh/node/SshdDropin";
import type { SshNodeOptions } from "../../../src/ssh/node/types";
import { noMaintenanceSsh } from "../../fakemachine";
import { newNodeBus, onNodeEvent } from "../../nodebus";
import { FakeSshd } from "../../ssh/node/fakesshd";
import { defined, rejectionOf, rejectsWith } from "../../support";
import { testNodeApp } from "../../wiring";

const cfg = { mode: "node", name: "win", roots: ["C:\\srv"], scope: "system", serviceUser: "svc" } as unknown as Config;
const ID1 = "0123456789ab";
const ID2 = "abcdef012345";
const REAL = process.platform === "win32";
const SYSTEM32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const SSH_ADD = join(SYSTEM32, "OpenSSH", "ssh-add.exe");
const FAKE_SSH = "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
const PIPE_START = "\\\\.\\pipe\\";

let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rc-winwire-"));
  dir = join(root, "ssh");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const instance = (id: string, sshRequests: boolean): Instance => ({
  id,
  path: `C:\\srv\\${id}`,
  name: id,
  state: "active",
  startedAt: null,
  settings: { createSession: true, spawnMode: "same-dir", sshRequests, sudoRequests: false },
});

function fakeInstances(list: Instance[]): Instances {
  return { list: () => Promise.resolve(list) } as unknown as Instances;
}

function keyBlob(): { publicKey: string; line: string } {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(defined(publicKey.export({ format: "jwk" }).x), "base64url");
  const name = Buffer.from("ssh-ed25519");
  const length = (size: number) => Buffer.from([0, 0, 0, size]);
  const blob = Buffer.concat([length(name.length), name, length(raw.length), raw]);
  return { publicKey: blob.toString("base64"), line: `ssh-ed25519 ${blob.toString("base64")}` };
}

/** Runs ssh-add -L against a pipe. It must be async: the agent runs in this process, and a blocking call would stop it. */
async function listKeys(pipe: string): Promise<string> {
  const proc = Bun.spawn([SSH_ADD, "-L"], {
    env: { ...process.env, SSH_AUTH_SOCK: pipe },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  return out + err;
}

function apiOf(options: SshNodeOptions | undefined): ReturnType<typeof sshGrantRouter> {
  const app = sshGrantRouter(defined(options), noMaintenanceSsh);
  app.onError(onError);
  return app;
}

const good = (): Promise<SshClientCheck> =>
  Promise.resolve({ ok: true, sshPath: FAKE_SSH, sshAddPath: SSH_ADD, version: "9.5" } as SshClientCheck);

const off = (reason: string) => (): Promise<SshClientCheck> => Promise.resolve({ ok: false, reason } as SshClientCheck);

function grantBody(grantId: string, requestId?: string) {
  const key = keyBlob();

  return {
    key,
    body: JSON.stringify({
      grantId,
      ...(requestId ? { requestId } : {}),
      instanceId: ID1,
      targetId: "nas",
      publicKey: key.publicKey,
      address: "10.0.0.2",
      port: 22,
      account: "root",
      hostKey: key.line,
      endsAt: Date.now() + 60_000,
    }),
  };
}

/** Pipes that cannot open. */
const busyPipes: WinSshParts["transports"] = () => ({
  control: () => ({ listen: () => Promise.reject(new Error("pipe busy")) }),
  agent: () => ({ listen: () => Promise.reject(new Error("pipe busy")) }),
  instance: () => ({ name: "busy", transport: { listen: () => Promise.reject(new Error("pipe busy")) } }),
});

/** The parts for a test: all fakes. A part in `overrides` wins. */
function winParts(overrides: Partial<WinSshParts> = {}): WinSshParts {
  return {
    checkClient: good,
    sid: () => "S-1-5-18",
    icacls: () => Promise.resolve({ code: 0, output: "" }),
    transports: busyPipes,
    deploySkill: () => Promise.resolve("unchanged"),
    runScript: () => Promise.reject(new Error("a test runs no provision script")),
    log: () => {},
    // The agent listens on the transport of `transports`: busy pipes, unless the test gives real ones.
    createAgent: (options) => new GrantAgent(options),
    createInstanceAgent: (options) => new InstanceAgent(options),
    clientConfig: { apply: () => Promise.resolve(), remove: () => Promise.resolve() },
    ...overrides,
  };
}

/** Real pipes, SID and icacls, for the tests that run on Windows only. They stay in the temp folder. */
const realParts = (overrides: Partial<WinSshParts> = {}): WinSshParts =>
  winParts({ sid: currentUserSid, icacls: runIcacls, transports: sshPipes, ...overrides });

describe.skipIf(!REAL)("a Windows node with SSH requests, on real pipes and real icacls in a temp folder", () => {
  function make(client: () => Promise<SshClientCheck>) {
    const bridge = new WinSshBridge();
    const events = newNodeBus();
    const node = createWindowsSsh(
      {
        cfg,
        instances: fakeInstances([instance(ID1, true), instance(ID2, false)]),
        events,
        dir,
        bridge,
      },
      realParts({ checkClient: client }),
    );
    return { bridge, events, node };
  }

  test("a request goes from the CLI, through the control pipe, to a grant with an agent pipe", async () => {
    const { bridge, events, node } = make(good);
    await node.start();

    try {
      expect(await bridge.refusal()).toBeUndefined();
      const env = defined(bridge.env)(ID1, { ssh: true, sudo: false });
      expect(env.CLAUDE_RC_SSH_CONTROL.startsWith(`${PIPE_START}claude-rc-control-`)).toBe(true);
      expect(env.CLAUDE_RC_CONTROL_ALLOW).toBe("ssh");
      const control = env.CLAUDE_RC_SSH_CONTROL;
      const token = env.CLAUDE_RC_SSH_TOKEN;
      defined(node.ssh).broker.setTargets([{ id: "nas", account: "root", address: "10.0.0.2" }]);

      const lines: string[] = [];
      await sshTargets({ control, token, out: (line) => lines.push(line) });
      expect(lines).toEqual(["nas  root@10.0.0.2"]);

      const requested = new Promise<NodeEvent>((resolve) => {
        const stop = onNodeEvent(events, (event) => {
          if (event.type === "ssh.request") {
            stop();
            resolve(event);
          }
        });
      });
      const out: string[] = [];
      const done = sshRequest({ control, token, targetId: "nas", out: (line) => out.push(line) });
      const event = await requested;
      if (event.type !== "ssh.request") throw new Error("not a request");
      expect(event.instanceId).toBe(ID1);

      const { key, body } = grantBody("g1", event.requestId);
      const api = apiOf(node.ssh);
      const response = await api.request("/grants", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(response.status).toBe(200);
      await done;

      const sshLine = defined(out.find((line) => line.includes(" -F ")));
      expect(sshLine.startsWith(`"${FAKE_SSH}" -F `)).toBe(true);
      const answer = (await response.json()) as { socket: string; config: string };
      expect(answer.socket.startsWith(`${PIPE_START}claude-rc-agent-`)).toBe(true);
      const config = readFileSync(answer.config, "utf8");
      expect(config).toContain("IdentityAgent //./pipe/claude-rc-agent-");
      expect(config).toContain("GlobalKnownHostsFile /dev/null");

      // The agent on the pipe lists the key of the grant.
      const listed = await listKeys(answer.socket);
      expect(listed).toContain(key.line);

      // A removal deletes the files and closes the pipe.
      const gone = await api.request("/grants/g1", { method: "DELETE" });
      expect(gone.status).toBe(204);
      expect(existsSync(answer.config)).toBe(false);
      expect(readdirSync(join(dir, ID1))).toEqual([]);
      const after = await listKeys(answer.socket);
      expect(after).not.toContain(key.line);
    } finally {
      await node.stop();
    }
  });

  test("a client that fails the check stops a grant with the plain reason", async () => {
    let usable = true;
    const { node } = make(() => (usable ? good() : off("The SSH client is too old")()));
    await node.start();

    try {
      usable = false;
      const api = apiOf(node.ssh);
      const response = await api.request("/grants", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: grantBody("g2").body,
      });
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("The SSH client is too old");
    } finally {
      await node.stop();
    }
  });

  test("the setting is refused and not offered without a usable client", async () => {
    const { bridge, node } = make(off("No SSH client is installed"));
    await node.start();

    try {
      expect(await bridge.refusal()).toBe("No SSH client is installed");
      expect(await defined(node.sshUsable)()).toBe(false);
    } finally {
      await node.stop();
    }
  });

  test("a new token for an instance ends the old one", async () => {
    const { bridge, node } = make(good);
    await node.start();

    try {
      const first = defined(bridge.env)(ID1, { ssh: true, sudo: true });
      const second = defined(bridge.env)(ID1, { ssh: true, sudo: true });
      expect(first.CLAUDE_RC_CONTROL_ALLOW).toBe("ssh,sudo");
      expect(second.CLAUDE_RC_SSH_TOKEN).not.toBe(first.CLAUDE_RC_SSH_TOKEN);
      await rejectsWith(
        sshTargets({ control: first.CLAUDE_RC_SSH_CONTROL, token: first.CLAUDE_RC_SSH_TOKEN, out: () => {} }),
      );
      await sshTargets({ control: second.CLAUDE_RC_SSH_CONTROL, token: second.CLAUDE_RC_SSH_TOKEN, out: () => {} });
    } finally {
      await node.stop();
    }
  });

  test("the skill goes to the home of the service user only when the client works", async () => {
    for (const [client, expected] of [
      [good, 1],
      [off("No SSH client is installed"), 0],
    ] as const) {
      const deployed: string[] = [];
      const node = createWindowsSsh(
        {
          cfg: { ...cfg, serviceHome: "C:/Users/svc", servicePath: "" },
          instances: fakeInstances([]),
          events: newNodeBus(),
          dir,
          bridge: new WinSshBridge(),
        },
        realParts({
          checkClient: client,
          deploySkill: (user) => {
            deployed.push(user.home);
            return Promise.resolve("written");
          },
        }),
      );
      await node.start();
      await node.stop();
      expect(deployed).toHaveLength(expected);
    }
  });

  test("installSkill = false deploys nothing", async () => {
    const deployed: string[] = [];
    const node = createWindowsSsh(
      {
        cfg: { ...cfg, installSkill: false },
        instances: fakeInstances([]),
        events: newNodeBus(),
        dir,
        bridge: new WinSshBridge(),
      },
      realParts({
        deploySkill: (user) => {
          deployed.push(user.home);
          return Promise.resolve("written");
        },
      }),
    );
    await node.start();
    await node.stop();
    expect(deployed).toEqual([]);
  });

  test("a failed start offers no setting and hands out no variables", async () => {
    const bridge = new WinSshBridge();
    const node = createWindowsSsh(
      {
        cfg,
        instances: fakeInstances([instance(ID1, true)]),
        events: newNodeBus(),
        dir,
        bridge,
      },
      realParts({ checkClient: good, transports: busyPipes }),
    );
    await node.start();
    expect(bridge.env).toBeUndefined();
    expect(await defined(node.sshUsable)()).toBe(false);
    expect(await bridge.refusal()).toBe("SSH requests are not ready on this node");
    await node.stop();
  });
});

/** An icacls that sets nothing, and lists back one entry for each grant of the last set, as the real one does. */
function listsWhatItSet(): WinSshParts["icacls"] {
  let entries: string[] = [];

  return (args) => {
    if (args.length > 1) {
      entries = args.filter((arg) => arg.startsWith("*"));
      return Promise.resolve({ code: 0, output: "" });
    }

    const listing = entries.map((entry, index) => `${index === 0 ? args[0] : ""} ${entry.slice(1)}`);
    return Promise.resolve({ code: 0, output: listing.join("\n") });
  };
}

/** A control pipe with no pipe: the test opens connections and reads the answer lines. */
function fakeControlPipe() {
  let pipes = 0;
  let accept: ((raw: RawConnection) => ConnectionHandler) | undefined;
  const control: AgentTransport = {
    listen: (handler) => {
      accept = handler;
      return Promise.resolve({ path: `${PIPE_START}claude-rc-control-fake`, stop: () => Promise.resolve() });
    },
  };

  const open = () => {
    const sent: string[] = [];
    let ended = false;
    const handler = defined(accept)({
      write: (bytes) => void sent.push(Buffer.from(bytes).toString("utf8")),
      end: () => void (ended = true),
    });
    return {
      send: (line: object) => {
        handler.data(new Uint8Array(Buffer.from(`${JSON.stringify(line)}\n`)));
      },
      lines: () =>
        sent
          .join("")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as unknown),
      ended: () => ended,
    };
  };

  const transports: WinSshParts["transports"] = () => ({
    control: () => control,
    agent: () => ({ listen: () => Promise.reject(new Error("a test opens no agent pipe")) }),
    instance: () => {
      const name = `${PIPE_START}claude-rc-instance-${(pipes += 1)}`;
      return { name, transport: { listen: () => Promise.resolve({ path: name, stop: () => Promise.resolve() }) } };
    },
  });
  return { transports, open };
}

describe("a Windows node with sudo requests, on a fake control pipe", () => {
  const sudoOnly = (id: string): Instance => ({
    ...instance(id, false),
    settings: { createSession: true, spawnMode: "same-dir", sshRequests: false, sudoRequests: true },
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  function make(list: Instance[], overrides: Partial<WinSshParts> = {}) {
    const bridge = new WinSshBridge();
    const events = newNodeBus();
    const pipe = fakeControlPipe();
    const instances = { list: () => Promise.resolve(list), update: () => Promise.resolve({}) } as unknown as Instances;
    const node = createWindowsSsh(
      { cfg, instances, events, dir, bridge },
      winParts({ transports: pipe.transports, icacls: listsWhatItSet(), ...overrides }),
    );
    return { bridge, events, node, pipe };
  }

  /** The parts with a skill deployer that records the folder of each skill it deploys: "ssh-access" when none. */
  function recordingDeploys() {
    const folders: string[] = [];

    const deploySkill: WinSshParts["deploySkill"] = (_user, skillDir) => {
      folders.push(skillDir ?? "ssh-access");
      return Promise.resolve("written");
    };

    return { folders, deploySkill };
  }

  test("the sudo skill goes to the service user when an instance has sudo requests on", async () => {
    const deploys = recordingDeploys();
    const { node } = make([sudoOnly(ID1), instance(ID2, true)], { deploySkill: deploys.deploySkill });
    await node.start();
    await node.stop();
    expect(deploys.folders.filter((folder) => folder === "sudo-access")).toHaveLength(1);
  });

  test("without an instance with sudo requests on, the sudo skill stays away until one turns them on", async () => {
    const deploys = recordingDeploys();
    const list = [instance(ID1, true)];
    const { node } = make(list, { deploySkill: deploys.deploySkill });
    await node.start();

    try {
      expect(deploys.folders).not.toContain("sudo-access");
      list.splice(0, 1, sudoOnly(ID1));
      await defined(node.instances).update?.(ID1, { sudoRequests: true });
      await tick();
      expect(deploys.folders.filter((folder) => folder === "sudo-access")).toHaveLength(1);
    } finally {
      await node.stop();
    }
  });

  test("installSkill = false deploys no sudo skill", async () => {
    const deploys = recordingDeploys();
    const bridge = new WinSshBridge();
    const pipe = fakeControlPipe();
    const node = createWindowsSsh(
      {
        cfg: { ...cfg, installSkill: false },
        instances: fakeInstances([sudoOnly(ID1)]),
        events: newNodeBus(),
        dir,
        bridge,
      },
      winParts({ transports: pipe.transports, icacls: listsWhatItSet(), deploySkill: deploys.deploySkill }),
    );
    await node.start();
    await node.stop();
    expect(deploys.folders).toEqual([]);
  });

  /** The id of the next `sudo.request` event. */
  function nextSudoRequest(events: ReturnType<typeof newNodeBus>): Promise<string> {
    return new Promise((resolve) => {
      const stop = onNodeEvent(events, (event) => {
        if (event.type !== "sudo.request") return;
        stop();
        resolve(event.requestId);
      });
    });
  }

  test("is not ready before the pipe opens", async () => {
    const { bridge } = make([sudoOnly(ID1)]);
    expect(await bridge.sudoRefusal()).toBe("sudo requests are not ready on this node");
  });

  test("a bridge with no node wiring refuses sudo requests", async () => {
    expect(await new WinSshBridge().sudoRefusal()).toBe("sudo requests are not turned on for this node");
  });

  test("a sudo-only instance gets a token, and its request reaches the broker and gets the link and the token", async () => {
    const { bridge, events, node, pipe } = make([sudoOnly(ID1)]);
    await node.start();

    try {
      expect(await bridge.sudoRefusal()).toBeUndefined();
      const env = defined(bridge.env)(ID1, { ssh: false, sudo: true });
      expect(env.CLAUDE_RC_CONTROL_ALLOW).toBe("sudo");
      const requested = nextSudoRequest(events);
      const conn = pipe.open();
      conn.send({ op: "sudo", nonce: "n1", token: env.CLAUDE_RC_SSH_TOKEN });
      const requestId = await requested;
      const broker = defined(node.sudo).broker;
      expect(broker.link(requestId, "https://auth.test/x")).toBe(true);
      expect(broker.ticket(requestId, "tok1")).toBe(true);
      await tick();
      expect(conn.lines()).toEqual([
        { ok: true, link: "https://auth.test/x" },
        { ok: true, token: "tok1" },
      ]);
      expect(conn.ended()).toBe(true);
    } finally {
      await node.stop();
    }
  });

  test("an instance that turns sudo off ends its waiting request, and its token loses sudo", async () => {
    const list = [sudoOnly(ID1)];
    const { bridge, events, node, pipe } = make(list);
    await node.start();

    try {
      const env = defined(bridge.env)(ID1, { ssh: false, sudo: true });
      const offEvents: string[] = [];
      const stop = onNodeEvent(events, (event) => {
        if (event.type === "sudo.instance-off") offEvents.push(event.instanceId);
      });
      const requested = nextSudoRequest(events);
      const waiting = pipe.open();
      waiting.send({ op: "sudo", nonce: "n1", token: env.CLAUDE_RC_SSH_TOKEN });
      await requested;

      list.splice(0, 1, { ...sudoOnly(ID1), settings: { ...defined(sudoOnly(ID1).settings), sudoRequests: false } });
      const synced = defined(node.instances);
      expect(typeof synced.update).toBe("function");
      await synced.update?.(ID1, { sudoRequests: false });
      await tick();
      expect(waiting.lines()).toEqual([{ ok: false, error: "the instance stopped sudo requests" }]);
      expect(offEvents).toEqual([ID1]);
      stop();

      // The old token no longer reaches the pipe at all: the instance has neither kind of request now.
      const after = pipe.open();
      after.send({ op: "sudo", nonce: "n2", token: env.CLAUDE_RC_SSH_TOKEN });
      await tick();
      expect(after.lines()).toEqual([]);
      expect(after.ended()).toBe(true);
    } finally {
      await node.stop();
    }
  });
});

describe("a Windows node with SSH turned off", () => {
  const auth: MiddlewareHandler = async (context, next) => {
    if (context.req.header("authorization") !== "Bearer ok") return context.json({ error: "unauthorized" }, 401);
    await next();
    return undefined;
  };

  function build(list: Instance[] = [], extra: Partial<Parameters<typeof createWindowsSsh>[0]> = {}) {
    return createWindowsSsh(
      {
        cfg,
        instances: fakeInstances(list),
        events: newNodeBus(),
        bridge: new WinSshBridge(),
        winEnabled: false,
        dir,
        ...extra,
      },
      winParts(),
    );
  }

  test("has no grant routes and answers 501, but keeps the managed routes", async () => {
    const ssh = build([], { dir });
    const app = testNodeApp({
      cfg,
      instances: ssh.instances,
      sshUsable: ssh.sshUsable,
      auth,
      ...(ssh.ssh ? { ssh: ssh.ssh } : {}),
      sshManaged: ssh.sshManaged,
    });
    app.onError(onError);
    expect(ssh.ssh).toBeUndefined();
    expect((await app.request("/api/ssh/status", { headers: { authorization: "Bearer ok" } })).status).toBe(501);
    // The managed routes work: a missing host key file is a 404 of the route, not a 501.
    const hostkey = await app.request("/api/ssh/hostkey", { headers: { authorization: "Bearer ok" } });
    expect(hostkey.status).not.toBe(501);
  });

  test("opens no socket and touches no folder", async () => {
    const ssh = build([instance(ID1, true)], { dir });
    await ssh.start();
    expect(existsSync(dir)).toBe(false);
    await ssh.stop();
  });

  test("reports SSH as not usable", async () => {
    expect(await build().sshUsable()).toBe(false);
  });

  test("deploys nothing", async () => {
    const calls: string[] = [];
    const ssh = build([instance(ID1, false)], {
      deploySkill: (user) => {
        calls.push(user.name);
        return Promise.resolve("written");
      },
    });
    await ssh.start();
    await ssh.skillsSettled();
    expect(calls).toEqual([]);
  });

  test("start does not check sshd", async () => {
    const fake = new FakeSshd();
    const ssh = build([], { dir, sshd: new SshdDropin(fake) });
    await ssh.start();
    await ssh.sshdSettled();
    expect(fake.calls).toEqual([]);
    await ssh.stop();
  });

  test("settles the sshd check at once", async () => {
    await build().sshdSettled();
  });
});

// A Windows node is not root, so the managed routes skip the sshd check and refuse an `sh` script: the node has no
// user switch. Both forms of the wiring give these options.
describe("the managed routes of a Windows node", () => {
  /** The commands that the script runner of the forms got. */
  const ran: string[] = [];

  const runScript: ScriptRunner = (command) => {
    ran.push(command.cmd);
    return Promise.resolve({ code: 0, stderr: "", stdout: "" });
  };

  const forms = {
    "with SSH turned off": () =>
      createWindowsSsh(
        {
          cfg,
          instances: fakeInstances([]),
          events: newNodeBus(),
          bridge: new WinSshBridge(),
          winEnabled: false,
          dir,
        },
        winParts({ runScript }),
      ),
    "with SSH requests": () =>
      createWindowsSsh(
        {
          cfg,
          instances: fakeInstances([]),
          events: newNodeBus(),
          bridge: new WinSshBridge(),
          dir,
        },
        winParts({ sid: () => "S-1-5-18", transports: busyPipes, runScript }),
      ),
  };

  for (const [name, make] of Object.entries(forms)) {
    test(`${name}: the sshd check answers skipped`, async () => {
      expect(await make().sshManaged.sshdReads("alice", ".ssh/authorized_keys")).toBe("skipped");
    });

    test(`${name}: an sh script is refused with 501`, async () => {
      const error = await rejectionOf(
        make().sshManaged.runAs("alice", { shell: "sh", script: "true" }, 1000),
        HttpError,
      );
      expect(error.status).toBe(501);
      expect(error.message).toBe("the node has no user switch");
    });

    test(`${name}: a powershell script reaches the PowerShell branch`, async () => {
      await make().sshManaged.runAs("alice", { shell: "powershell", script: "x" }, 1000);
      expect(ran.at(-1)).toBe("powershell");
    });
  }
});

describe("access on the first connection on a Windows node, on fake pipes", () => {
  const targets = [{ id: "nas", account: "root", address: "10.0.0.2" }];

  function make(list: Instance[], installSshConfig?: boolean) {
    const calls: string[] = [];
    const bridge = new WinSshBridge();
    const events = newNodeBus();
    onNodeEvent(events, (event) => calls.push(event.type));
    const instances = { list: () => Promise.resolve(list), update: () => Promise.resolve({}) } as unknown as Instances;
    const node = createWindowsSsh(
      {
        cfg: { ...cfg, ...(installSshConfig === undefined ? {} : { installSshConfig }) },
        instances,
        events,
        dir,
        bridge,
      },
      winParts({
        transports: fakeControlPipe().transports,
        icacls: listsWhatItSet(),
        createInstanceAgent: ({ instanceId }) => ({
          start: () => Promise.resolve(void calls.push(`start ${instanceId}`)).then(() => "pipe"),
          stop: () => Promise.resolve(void calls.push(`stop ${instanceId}`)),
        }),
        clientConfig: {
          apply: (list) => Promise.resolve(void calls.push(`apply ${list.length}`)),
          remove: () => Promise.resolve(void calls.push("remove")),
        },
      }),
    );
    return { bridge, calls, node };
  }

  test("each start of an instance with SSH requests gets a new agent pipe, and the old one closes", async () => {
    const { bridge, calls, node } = make([instance(ID1, true)]);
    await node.start();
    const start = () => defined(bridge.env)(ID1, { ssh: true, sudo: false }).CLAUDE_RC_SSH_AGENT;
    expect(start()).toBe(`${PIPE_START}claude-rc-instance-1`);
    expect(start()).toBe(`${PIPE_START}claude-rc-instance-2`);
    await node.stop();
    expect(calls).toEqual([`start ${ID1}`, `start ${ID1}`, `stop ${ID1}`, `stop ${ID1}`]);
  });

  test("an instance with sudo requests only gets no agent", async () => {
    const { bridge, calls, node } = make([instance(ID1, false)]);
    await node.start();
    expect(defined(bridge.env)(ID1, { ssh: false, sudo: true })).not.toHaveProperty("CLAUDE_RC_SSH_AGENT");
    await node.stop();
    expect(calls).toEqual([]);
  });

  test("an instance that turns SSH requests off loses its agent before the hub hears of it", async () => {
    const list = [instance(ID1, true)];
    const { bridge, calls, node } = make(list);
    await node.start();
    defined(bridge.env)(ID1, { ssh: true, sudo: false });
    list.splice(0, 1, instance(ID1, false));
    await defined(node.instances).update?.(ID1, { sshRequests: false });
    expect(calls).toEqual([`start ${ID1}`, `stop ${ID1}`, "ssh.instance-off"]);
    await node.stop();
  });

  test("an instance that starts again while another one loses its agent keeps its new token and agent", async () => {
    const list = [instance(ID1, true), instance(ID2, true)];
    const { bridge, calls, node } = make(list);
    await node.start();
    const start = (id: string) => defined(bridge.env)(id, { ssh: true, sudo: false });
    start(ID1);
    start(ID2);
    list.splice(0, 2, instance(ID1, false), instance(ID2, false));
    const updated = defined(node.instances).update?.(ID1, { sshRequests: false });
    // The agent of the first instance closes now, so the reconcile waits with its old list.
    while (!calls.includes(`stop ${ID1}`)) await Promise.resolve();
    start(ID2);
    await updated;
    expect(calls.filter((call) => call === `stop ${ID2}`)).toHaveLength(1);
    expect(calls.filter((call) => call === "ssh.instance-off")).toHaveLength(1);
    await node.stop();
  });

  test("the targets of the hub go into the ssh config, unless the owner turned it off", async () => {
    const written = make([]);
    await written.node.start();
    defined(written.node.ssh).broker.setTargets(targets);
    await written.node.stop();
    expect(written.calls).toEqual(["apply 1"]);

    const off = make([], false);
    await off.node.start();
    defined(off.node.ssh).broker.setTargets(targets);
    await off.node.stop();
    expect(off.calls).toEqual(["remove"]);
  });
});
