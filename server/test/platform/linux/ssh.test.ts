import type { MiddlewareHandler } from "hono";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onError } from "../../../src/app";
import type { Config } from "../../../src/config/parse";
import { NodeStreamState } from "../../../src/hosts/NodeStreamState";
import type { NodeEvent } from "../../../src/hosts/NodeStreamState";
import type { Instance, Instances } from "../../../src/instances/types";
import type { LinuxSshParts } from "../../../src/platform/linux/LinuxNodeSsh";
import { accountIdentity, removeGrantFiles } from "../../../src/platform/linux/ssh";
import { HttpError } from "../../../src/shared/HttpError";
import type { SystemUser, UserDirectory } from "../../../src/shared/users";
import { DROPIN_MARKER, DROPIN_PATH, SshdDropin } from "../../../src/ssh/node/SshdDropin";
import { fakeLinuxSsh } from "../../fakessh";
import { newNodeBus, onNodeEvent } from "../../nodebus";
import { FakeSshd } from "../../ssh/node/fakesshd";
import { defined, noSkill, rejection } from "../../support";
import { testNodeApp } from "../../wiring";
import { expectSwitch, hostHasSetpriv } from "./switchcheck";

const cfg = { mode: "node", name: "pi", roots: ["/srv"], scope: "system", serviceUser: "svc" } as unknown as Config;
const ID1 = "0123456789ab";
const ID2 = "abcdef012345";

const ACCOUNTS: SystemUser[] = [
  { name: "svc", uid: 999, gid: 998, home: "/var/lib/svc" },
  { name: "alice", uid: 1000, gid: 1001, home: "/home/alice" },
  { name: "root", uid: 0, gid: 0, home: "/root" },
];
const users: UserDirectory = {
  list: () => Promise.resolve(ACCOUNTS),
  get: (name) => Promise.resolve(ACCOUNTS.find((account) => account.name === name)),
  lookup: (name) => Promise.resolve(ACCOUNTS.find((account) => account.name === name)),
};

let root: string;
let dir: string;
let logged: string[];
let chowns: [string, number, number][];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rc-wire-"));
  dir = join(root, "ssh");
  logged = [];
  chowns = [];
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function instance(id: string, sshRequests: boolean, user?: string, sudoRequests = false): Instance {
  return {
    id,
    path: `/srv/${id}`,
    name: id,
    state: "active",
    startedAt: null,
    ...(user ? { user } : {}),
    settings: { createSession: true, spawnMode: "same-dir", sshRequests, sudoRequests },
  };
}

/** A list of instances that a test can change, with the methods that change it. */
function fakeInstances(initial: Instance[]) {
  const state = { list: initial, calls: [] as string[], fail: false };
  const instances = {
    list: () => (state.fail ? Promise.reject(new Error("list broke")) : Promise.resolve(state.list)),
    start: () => Promise.resolve(defined(state.list[0])),
    stop: (id: string) => {
      state.calls.push(`stop ${id}`);
      state.list = state.list.filter((item) => item.id !== id);
      return Promise.resolve();
    },
    update: (id: string, patch: { sshRequests?: boolean; sudoRequests?: boolean }) => {
      state.calls.push(`update ${id}`);
      state.list = state.list.map((item) =>
        item.id === id && item.settings
          ? {
              ...item,
              settings: {
                ...item.settings,
                sshRequests: patch.sshRequests ?? item.settings.sshRequests,
                sudoRequests: patch.sudoRequests ?? item.settings.sudoRequests,
              },
            }
          : item,
      );
      return Promise.resolve({
        instance: defined(state.list[0]),
        previous: defined(state.list[0]).settings,
        applied: true,
      });
    },
  };

  return { state, instances: instances as unknown as Instances };
}

function build(
  initial: Instance[],
  extra: Partial<Parameters<typeof fakeLinuxSsh>[0]> = {},
  parts: Partial<LinuxSshParts> = {},
): { ssh: ReturnType<typeof fakeLinuxSsh>; state: ReturnType<typeof fakeInstances>["state"] } {
  const fake = fakeInstances(initial);
  const options = {
    cfg,
    instances: fake.instances,
    events: newNodeBus(),
    dir,
    users,
    isRoot: () => true,
    deploySkill: noSkill,
    chown: (path: string, uid: number, gid: number) => {
      chowns.push([path, uid, gid]);
      return Promise.resolve();
    },
    log: (line: string) => void logged.push(line),
    ...extra,
  };
  const ssh = fakeLinuxSsh(options, parts);

  return { ssh, state: fake.state };
}

const socketOf = (id: string) => join(dir, id, "control.sock");

describe("the SSH parts of a node on Linux", () => {
  test("the grant routes and the managed routes both exist", () => {
    const { ssh } = build([]);
    expect(ssh.ssh).toBeDefined();
    expect(ssh.sshManaged.runAs).toBeDefined();
  });

  test("an opted-in instance gets a control socket, owned by its user, and an opted-out one gets none", async () => {
    const { ssh } = build([instance(ID1, true, "alice"), instance(ID2, false, "alice")]);
    await ssh.start();
    expect(existsSync(socketOf(ID1))).toBe(true);
    expect(existsSync(socketOf(ID2))).toBe(false);
    expect(statSync(dir).mode & 0o777).toBe(0o711);
    expect(statSync(join(dir, ID1)).mode & 0o777).toBe(0o700);
    expect(chowns).toContainEqual([join(dir, ID1), 1000, 1001]);
    // The socket is chowned in the staging folder of the node, then moved into the folder of the instance.
    expect(
      chowns.some(([path, uid, gid]) => path.startsWith(join(dir, ".stage")) && uid === 1000 && gid === 1001),
    ).toBe(true);
    expect(chowns.map(([path]) => path)).not.toContain(socketOf(ID1));
    await ssh.stop();
    expect(existsSync(socketOf(ID1))).toBe(false);
  });

  test("an instance without a user runs as the service user", async () => {
    const { ssh } = build([instance(ID1, true)]);
    await ssh.start();
    expect(chowns).toContainEqual([join(dir, ID1), 999, 998]);
    await ssh.stop();
  });

  test("a settings change opens and closes the socket, and a stop closes it", async () => {
    const { ssh, state } = build([instance(ID1, false, "alice"), instance(ID2, true, "alice")]);
    await ssh.start();
    expect(existsSync(socketOf(ID1))).toBe(false);

    await ssh.instances.update?.(ID1, { sshRequests: true });
    expect(existsSync(socketOf(ID1))).toBe(true);
    await ssh.instances.update?.(ID1, { sshRequests: false });
    expect(existsSync(socketOf(ID1))).toBe(false);
    expect(existsSync(socketOf(ID2))).toBe(true);

    await ssh.instances.stop(ID2);
    expect(existsSync(socketOf(ID2))).toBe(false);
    expect(state.calls).toEqual([`update ${ID1}`, `update ${ID1}`, `stop ${ID2}`]);
    await ssh.stop();
  });

  test("a control that the reconcile stops emits ssh.instance-off, and a node stop emits nothing", async () => {
    const events = newNodeBus();
    const state = new NodeStreamState(events);
    const seen: NodeEvent[] = [];
    onNodeEvent(events, (event) => seen.push(event));
    const { ssh } = build([instance(ID1, true, "alice"), instance(ID2, true, "alice")], { events });
    await ssh.start();
    await ssh.instances.update?.(ID1, { sshRequests: false });
    expect(seen).toEqual([{ type: "ssh.instance-off", instanceId: ID1 }]);
    await ssh.instances.stop(ID2);
    expect(seen).toEqual([
      { type: "ssh.instance-off", instanceId: ID1 },
      { type: "ssh.instance-off", instanceId: ID2 },
    ]);
    // The event is for the hub only: it does not touch the update state of the node.
    expect(state.snapshotUpdate()).toBeNull();
    await ssh.instances.update?.(ID1, { sshRequests: true });
    seen.length = 0;
    await ssh.stop();
    expect(seen).toEqual([]);
  });

  test("turning sudo off ends the waiting sudo requests of the instance", async () => {
    const { ssh } = build([instance(ID1, false, "alice", true)]);
    await ssh.start();
    // The handler is attached first: the request now ends at the start of the update, before the socket stops.
    const failure = rejection(ssh.sudo.broker.request({ instanceId: ID1, nonce: "n" }, () => {}));
    await ssh.instances.update?.(ID1, { sudoRequests: false });
    expect((await failure).message).toBe("the instance stopped sudo requests");
    await ssh.stop();
  });

  test("turning sudo off sends the reason to the waiting session before the socket closes", async () => {
    const events = newNodeBus();
    const asked = Promise.withResolvers<undefined>();
    onNodeEvent(events, (event) => {
      if (event.type === "sudo.request") asked.resolve(undefined);
    });
    const { ssh } = build([instance(ID1, false, "alice", true)], { events });
    await ssh.start();
    let received = "";
    const closed = Promise.withResolvers<undefined>();
    const client = await Bun.connect({
      unix: socketOf(ID1),
      socket: {
        open: (socket) => {
          socket.write('{"op":"sudo","nonce":"abc"}\n');
        },
        data: (_socket, chunk) => {
          received += Buffer.from(chunk).toString("utf8");
        },
        close: () => {
          closed.resolve(undefined);
        },
        error: () => {},
      },
    });
    await asked.promise;
    await ssh.instances.update?.(ID1, { sudoRequests: false });
    await Promise.race([closed.promise, Bun.sleep(3000)]);
    client.end();
    const lines = received
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([{ ok: false, error: "the instance stopped sudo requests" }]);
    expect(existsSync(socketOf(ID1))).toBe(false);
    await ssh.stop();
  });

  test("a sudo-only instance gets a socket, and the socket stays while one of the two is on", async () => {
    const events = newNodeBus();
    const seen: NodeEvent[] = [];
    onNodeEvent(events, (event) => seen.push(event));
    const { ssh } = build([instance(ID1, false, "alice", true), instance(ID2, true, "alice", true)], { events });
    await ssh.start();
    expect(existsSync(socketOf(ID1))).toBe(true);
    expect(existsSync(socketOf(ID2))).toBe(true);

    // SSH off, sudo on: the socket stays and the hub ends the SSH grants.
    await ssh.instances.update?.(ID2, { sshRequests: false });
    expect(existsSync(socketOf(ID2))).toBe(true);
    expect(seen).toEqual([{ type: "ssh.instance-off", instanceId: ID2 }]);

    // Sudo off on the sudo-only instance: the socket goes and only the sudo event comes.
    await ssh.instances.update?.(ID1, { sudoRequests: false });
    expect(existsSync(socketOf(ID1))).toBe(false);
    expect(seen.slice(1)).toEqual([{ type: "sudo.instance-off", instanceId: ID1 }]);

    // The last one off: only the sudo event, because SSH was off already.
    seen.length = 0;
    await ssh.instances.update?.(ID2, { sudoRequests: false });
    expect(existsSync(socketOf(ID2))).toBe(false);
    expect(seen).toEqual([{ type: "sudo.instance-off", instanceId: ID2 }]);
    await ssh.stop();
  });

  test("an instance with both on that loses both emits both events", async () => {
    const events = newNodeBus();
    const seen: NodeEvent[] = [];
    onNodeEvent(events, (event) => seen.push(event));
    const { ssh } = build([instance(ID1, true, "alice", true)], { events });
    await ssh.start();
    await ssh.instances.stop(ID1);
    expect(seen).toEqual([
      { type: "ssh.instance-off", instanceId: ID1 },
      { type: "sudo.instance-off", instanceId: ID1 },
    ]);
    await ssh.stop();
  });

  test("a failing reconcile logs one line and never throws", async () => {
    const { ssh, state } = build([instance(ID1, true, "alice")]);
    state.fail = true;
    await ssh.start();
    expect(logged).toEqual(["ssh controls: cannot update: list broke"]);
    // The change itself still answers.
    state.fail = false;
    await ssh.instances.stop(ID1);
    await ssh.stop();
  });

  test("a change that keeps the same kinds on keeps the same socket", async () => {
    const { ssh } = build([instance(ID1, true, "alice")]);
    await ssh.start();
    const before = statSync(socketOf(ID1)).ino;
    await ssh.instances.update?.(ID1, { sshRequests: true });
    expect(statSync(socketOf(ID1)).ino).toBe(before);
    await ssh.stop();
  });

  test("a kind that turns on keeps a socket and emits no event", async () => {
    const events = newNodeBus();
    const seen: NodeEvent[] = [];
    onNodeEvent(events, (event) => seen.push(event));
    const { ssh } = build([instance(ID1, true, "alice")], { events });
    await ssh.start();
    await ssh.instances.update?.(ID1, { sudoRequests: true });
    expect(existsSync(socketOf(ID1))).toBe(true);
    expect(seen).toEqual([]);
    await ssh.stop();
  });

  test("an instance whose user is not in the passwd file still gets a socket, without a chown", async () => {
    const { ssh } = build([instance(ID1, true, "ghost")]);
    await ssh.start();
    expect(existsSync(socketOf(ID1))).toBe(true);
    expect(chowns).toEqual([]);
    expect(logged.filter((line) => line.startsWith("ssh control"))).toEqual([]);
    await ssh.stop();
  });

  test("on a user-scope node an instance without a user is owned by the node user", async () => {
    const uid = defined(process.getuid?.());
    const gid = defined(process.getgid?.());
    const { ssh } = build([instance(ID1, true)], { cfg: { ...cfg, scope: "user" } });
    await ssh.start();
    expect(chowns).toContainEqual([join(dir, ID1), uid, gid]);
    await ssh.stop();
  });

  test("a control that cannot start logs one line and the others go on", async () => {
    // The folder of the first instance is a file, so its control cannot start.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ID1), "not a folder");
    const { ssh } = build([instance(ID1, true, "alice"), instance(ID2, true, "alice")]);
    await ssh.start();
    expect(logged.length).toBe(1);
    expect(logged[0]).toContain(`ssh control of ${ID1}: cannot start`);
    expect(existsSync(socketOf(ID2))).toBe(true);
    await ssh.stop();
  });

  test("a Linux node always reports SSH as usable", async () => {
    const { ssh } = build([]);
    expect(await ssh.sshUsable()).toBe(true);
  });

  test("the methods that are not there stay missing and the others pass through", () => {
    const { ssh } = build([]);
    expect(Reflect.get(ssh.instances, "pause")).toBeUndefined();
    expect(typeof ssh.instances.list).toBe("function");
  });
});

describe("the grant routes of a Linux node", () => {
  const auth: MiddlewareHandler = async (context, next) => {
    if (context.req.header("authorization") !== "Bearer ok") return context.json({ error: "unauthorized" }, 401);
    await next();
    return undefined;
  };

  const appFor = () => {
    const { ssh } = build([]);
    const app = testNodeApp({
      cfg,
      instances: ssh.instances,
      sshUsable: ssh.sshUsable,
      auth,
      ssh: ssh.ssh,
      sshManaged: ssh.sshManaged,
    });
    app.onError(onError);
    return { app, ssh };
  };

  const get = (app: ReturnType<typeof testNodeApp>) =>
    app.request("/api/ssh/status", { headers: { authorization: "Bearer ok" } });

  test("a node on Linux answers on the grant routes", async () => {
    const { app } = appFor();
    expect((await get(app)).status).toBe(200);
  });
});

describe("accountIdentity", () => {
  const make = (isRoot: boolean, ownUid?: number) =>
    accountIdentity(
      cfg,
      users,
      () => isRoot,
      () => ownUid,
    );

  test("gives the uid and gid of every account that exists", async () => {
    const identityFor = make(true);

    for (const account of ACCOUNTS) {
      const identity = await identityFor(account.name);
      expect(identity).toMatchObject({ uid: account.uid, gid: account.gid, home: account.home });
      expect(identity.path).toContain(`${account.home}/.local/bin`);
    }
  });

  // Needs setpriv on the host to build the wrapped command.
  test.skipIf(!hostHasSetpriv)(
    "on a root node every account runs a command through setpriv as its uid and gid",
    async () => {
      const identityFor = make(true);
      for (const account of ACCOUNTS) expectSwitch(await identityFor(account.name), account.uid, account.gid);
    },
  );

  test("an unknown account or no account is a 400, never the node user", async () => {
    const identityFor = make(true);

    for (const account of ["nobody-here", "../x", "", undefined]) {
      const error = await rejection(identityFor(account));
      expect(error).toBeInstanceOf(HttpError);
      expect(Reflect.get(error, "status")).toBe(400);
    }
  });

  test("a node that is not root runs only as itself and refuses another account", async () => {
    const identityFor = make(false, 1000);
    const identity = await identityFor("alice");
    expect(identity.home).toBe("/home/alice");
    expect(identity.path).toContain("/home/alice/.local/bin");
    expect(identity.uid).toBeUndefined();
    expect(identity.gid).toBeUndefined();
    const error = await rejection(identityFor("svc"));
    expect(error).toBeInstanceOf(HttpError);
    expect(Reflect.get(error, "status")).toBe(400);
  });
});

describe("removeGrantFiles", () => {
  test("removes the grant files of every instance folder and keeps all else", async () => {
    mkdirSync(join(dir, ID1), { recursive: true });
    mkdirSync(join(dir, ID2), { recursive: true });
    for (const name of ["g1.sock", "g1.config", "g1.known_hosts", "control.sock", "notes.txt"])
      writeFileSync(join(dir, ID1, name), "x");
    writeFileSync(join(dir, ID2, "g2.config"), "x");
    writeFileSync(join(dir, "top.sock"), "x");
    await removeGrantFiles(dir);
    expect(existsSync(join(dir, ID1, "notes.txt"))).toBe(true);
    for (const name of ["g1.sock", "g1.config", "g1.known_hosts", "control.sock"])
      expect(existsSync(join(dir, ID1, name))).toBe(false);
    expect(existsSync(join(dir, ID2, "g2.config"))).toBe(false);
    expect(existsSync(join(dir, "top.sock"))).toBe(true); // only the folders of the instances are cleaned
  });

  test("removes the .pub file of a grant and a socket left in the staging folder", async () => {
    mkdirSync(join(dir, ID1), { recursive: true });
    mkdirSync(join(dir, ".stage"), { recursive: true });
    writeFileSync(join(dir, ID1, "g1.pub"), "x");
    writeFileSync(join(dir, ".stage", "0b1c.sock"), "x");
    await removeGrantFiles(dir);
    expect(existsSync(join(dir, ID1, "g1.pub"))).toBe(false);
    expect(existsSync(join(dir, ".stage", "0b1c.sock"))).toBe(false);
  });

  test("never follows a link", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.config"), "x");
    writeFileSync(join(outside, "target.sock"), "x");
    mkdirSync(join(dir, ID1), { recursive: true });
    symlinkSync(outside, join(dir, ID2)); // a folder that is a link
    symlinkSync(join(outside, "target.sock"), join(dir, ID1, "g.sock")); // a file that is a link
    await removeGrantFiles(dir);
    expect(existsSync(join(outside, "keep.config"))).toBe(true);
    expect(existsSync(join(outside, "target.sock"))).toBe(true);
    expect(() => statSync(join(dir, ID1, "g.sock"))).toThrow(); // the link is gone, and the target is not
  });

  test("a top folder that is a link or is missing is left alone", async () => {
    await removeGrantFiles(join(root, "missing"));
    const outside = join(root, "outside");
    mkdirSync(join(outside, ID1), { recursive: true });
    writeFileSync(join(outside, ID1, "g.sock"), "x");
    symlinkSync(outside, dir);
    await removeGrantFiles(dir);
    expect(existsSync(join(outside, ID1, "g.sock"))).toBe(true);
  });

  test("a start removes the old grant files and keeps the control socket that it made", async () => {
    mkdirSync(join(dir, ID1), { recursive: true });
    writeFileSync(join(dir, ID1, "old.sock"), "x");
    writeFileSync(join(dir, ID1, "control.sock"), "stale");
    const { ssh } = build([instance(ID1, true, "alice")]);
    await ssh.start();
    expect(existsSync(join(dir, ID1, "old.sock"))).toBe(false);
    expect(existsSync(socketOf(ID1))).toBe(true);
    // A fresh socket: a client can connect to it.
    const socket = await Bun.connect({
      unix: socketOf(ID1),
      socket: { data: () => undefined, error: () => undefined },
    });
    socket.end();
    await ssh.stop();
  });
});

describe("the skill of the node", () => {
  interface SkillCall {
    name: string;
    home: string;
    uid?: number;
    gid?: number;
  }

  function skillBuild(
    initial: Instance[],
    deploy?: (user: SkillCall) => Promise<"written" | "unchanged" | "kept-foreign" | "failed">,
  ) {
    const calls: SkillCall[] = [];
    const built = build(initial, {
      deploySkill: async (user) => {
        calls.push({
          name: user.name,
          home: user.home,
          ...(user.uid !== undefined ? { uid: user.uid } : {}),
          ...(user.gid !== undefined ? { gid: user.gid } : {}),
        });
        return deploy ? deploy(user) : "written";
      },
    });

    return { ...built, calls };
  }

  test("a start deploys for the service user and for each instance user once, as that user", async () => {
    const { ssh, calls } = skillBuild([instance(ID1, false, "alice"), instance(ID2, false)]);
    await ssh.start();
    await ssh.skillsSettled();
    expect(calls.map((call) => call.name).sort()).toEqual(["alice", "svc"]);
    expect(calls).toContainEqual({ name: "alice", home: "/home/alice", uid: 1000, gid: 1001 });
    expect(calls.find((call) => call.name === "svc")?.uid).toBe(999);
    await ssh.stop();
  });

  test("it runs in the background: start does not wait for a slow deployer", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ssh, calls } = skillBuild([], async () => {
      await gate;
      return "written";
    });
    await ssh.start();
    // start returned while the deployer still waits.
    expect(calls).toHaveLength(1);
    let settled = false;
    void ssh.skillsSettled().then(() => {
      settled = true;
    });
    await Bun.sleep(20);
    expect(settled).toBe(false);
    release();
    await ssh.skillsSettled();
    expect(settled).toBe(true);
    await ssh.stop();
  });

  test("a reconcile after a change deploys for a new user only, and not again for the same user", async () => {
    const { ssh, state, calls } = skillBuild([instance(ID1, true, "alice")]);
    await ssh.start();
    await ssh.skillsSettled();
    expect(calls).toHaveLength(2);
    state.list = [...state.list, instance(ID2, false, "root")];
    await ssh.instances.update?.(ID1, {});
    await ssh.skillsSettled();
    expect(calls.map((call) => call.name).sort()).toEqual(["alice", "root", "svc"]);
    await ssh.stop();
  });

  test("a failing deployer does not stop the start or the reconcile, and is tried again at the next reconcile", async () => {
    let attempts = 0;
    const { ssh, calls } = skillBuild([instance(ID1, true, "alice")], (user) => {
      if (user.name === "alice") {
        attempts += 1;
        return Promise.reject(new Error("disk full"));
      }

      return Promise.resolve("failed");
    });
    await ssh.start();
    await ssh.skillsSettled();
    // The control socket still came up.
    expect(existsSync(socketOf(ID1))).toBe(true);
    expect(logged.some((line) => line.includes("ssh skill for alice") && line.includes("disk full"))).toBe(true);
    expect(attempts).toBe(1);
    await ssh.instances.update?.(ID1, {});
    await ssh.skillsSettled();
    expect(attempts).toBe(2);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    await ssh.stop();
  });

  test("a changed skill text is deployed again", async () => {
    let text = "one";
    const names: string[] = [];
    const { ssh } = build([instance(ID1, false, "alice")], {
      skillContent: () => text,
      deploySkill: (user) => {
        names.push(user.name);
        return Promise.resolve("written");
      },
    });
    await ssh.start();
    await ssh.skillsSettled();
    expect(names.sort()).toEqual(["alice", "svc"]);
    text = "two";
    await ssh.instances.update?.(ID1, {});
    await ssh.skillsSettled();
    expect(names).toHaveLength(4);
    await ssh.stop();
  });

  test("a list that fails still deploys for the service user", async () => {
    const { ssh, state, calls } = skillBuild([]);
    state.fail = true;
    await ssh.start();
    await ssh.skillsSettled();
    expect(calls.map((call) => call.name)).toEqual(["svc"]);
    await ssh.stop();
  });

  test("install_skill = false deploys nothing", async () => {
    const calls: string[] = [];
    const fake = fakeInstances([instance(ID1, false, "alice")]);
    const ssh = fakeLinuxSsh({
      cfg: { ...cfg, installSkill: false },
      instances: fake.instances,
      events: newNodeBus(),
      dir,
      users,
      isRoot: () => true,
      deploySkill: (user) => {
        calls.push(user.name);
        return Promise.resolve("written");
      },
    });
    await ssh.start();
    await ssh.skillsSettled();
    expect(calls).toEqual([]);
    await ssh.stop();
  });

  test("a node user scope deploys for the home of the node user", async () => {
    const calls: { name: string; home: string; uid?: number }[] = [];
    const fake = fakeInstances([]);
    const ssh = fakeLinuxSsh({
      cfg: { ...cfg, scope: "user", serviceHome: "/home/me", servicePath: "/bin" },
      instances: fake.instances,
      events: newNodeBus(),
      dir,
      users,
      isRoot: () => false,
      deploySkill: (user) => {
        calls.push({ name: user.name, home: user.home, ...(user.uid !== undefined ? { uid: user.uid } : {}) });
        return Promise.resolve("written");
      },
    });
    await ssh.start();
    await ssh.skillsSettled();
    expect(calls).toEqual([{ name: "the node user", home: "/home/me" }]);
    await ssh.stop();
  });

  test("the sudo skill goes only to users of instances with sudoRequests on, and the ssh skill is unchanged", async () => {
    const calls: string[] = [];
    const { ssh } = build([instance(ID1, false, "alice", true), instance(ID2, true)], {
      deploySkill: (user, dir) => {
        calls.push(`${dir ?? "ssh-access"}:${user.name}`);
        return Promise.resolve("written");
      },
    });
    await ssh.start();
    await ssh.skillsSettled();
    expect(calls.sort()).toEqual(["ssh-access:alice", "ssh-access:svc", "sudo-access:alice"]);
    await ssh.stop();
  });
});

describe("the sshd check at the start of a node", () => {
  const MANAGED_LIST = "AuthorizedKeysFile .ssh/authorized_keys .ssh/authorized_keys.claude-rc";
  const sshdCalls = (fake: FakeSshd) => fake.calls.filter((call) => call.startsWith("sshd"));

  test("start logs one line on a root node when sshd does not read the key file", async () => {
    const fake = new FakeSshd();
    const { ssh } = build([], { sshd: new SshdDropin(fake) });
    await ssh.start();
    await ssh.sshdSettled();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("~/.ssh/authorized_keys.claude-rc");
    expect(logged[0]).toContain("sudo claude-rc node sshd install");
    await ssh.stop();
  });

  test("start logs nothing when sshd reads the file", async () => {
    const fake = new FakeSshd();
    fake.files.set(DROPIN_PATH, `${DROPIN_MARKER}\n${MANAGED_LIST}\n`);
    const { ssh } = build([], { sshd: new SshdDropin(fake) });
    await ssh.start();
    await ssh.sshdSettled();
    expect(logged).toEqual([]);
    expect(sshdCalls(fake)).toEqual(["sshdEffective"]);
    await ssh.stop();
  });

  test("start does not check on a node that is not root", async () => {
    const fake = new FakeSshd();
    const { ssh } = build([], { sshd: new SshdDropin(fake), isRoot: () => false });
    await ssh.start();
    await ssh.sshdSettled();
    expect(fake.calls).toEqual([]);
    // A node that is not root cannot switch to svc, so only the skill logs.
    expect(logged.filter((line) => line.includes("sshd"))).toEqual([]);
    await ssh.stop();
  });

  test("start logs one line when sshd cannot be checked, and the start still ends", async () => {
    const fake = new FakeSshd();
    fake.effective = () => undefined;
    const { ssh } = build([instance(ID1, true, "alice")], { sshd: new SshdDropin(fake) });
    await ssh.start();
    await ssh.sshdSettled();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("cannot check");
    expect(logged[0]).toContain("sshd is not installed");
    // The rest of the start ran.
    expect(existsSync(socketOf(ID1))).toBe(true);
    await ssh.stop();
  });

  test("a check that throws a plain error also logs one line", async () => {
    const fake = new FakeSshd();

    fake.effective = () => {
      throw new Error("spawn failed");
    };

    const { ssh } = build([], { sshd: new SshdDropin(fake) });
    await ssh.start();
    await ssh.sshdSettled();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("spawn failed");
    await ssh.stop();
  });

  test("a hung sshd -T does not delay the start", async () => {
    const fake = new FakeSshd();

    let release = () => {};

    const hung = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });

    fake.sshdEffective = () => {
      fake.calls.push("sshdEffective");
      return hung;
    };

    const { ssh } = build([instance(ID1, true, "alice")], { sshd: new SshdDropin(fake) });
    await ssh.start();
    expect(existsSync(socketOf(ID1))).toBe(true);
    let settled = false;
    void ssh.sshdSettled().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect(logged).toEqual([]);

    release();
    await ssh.sshdSettled();
    expect(logged).toHaveLength(1);
    await ssh.stop();
  });

  test("the line for a machine without sshd ends with the command to run", async () => {
    const fake = new FakeSshd();
    fake.effective = () => undefined;
    const { ssh } = build([], { sshd: new SshdDropin(fake) });
    await ssh.start();
    await ssh.sshdSettled();
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("Nothing was changed");
    expect(logged[0]).toMatch(/sudo claude-rc node sshd check$/);
    await ssh.stop();
  });

  test("without sshd the start checks nothing", async () => {
    const { ssh } = build([]);
    await ssh.start();
    await ssh.sshdSettled();
    expect(logged).toEqual([]);
    await ssh.stop();
  });

  test("the managed routes use the sshd of the wiring for the check", async () => {
    const fake = new FakeSshd();
    const { ssh } = build([], { sshd: new SshdDropin(fake) });
    const reads = defined(ssh.sshManaged.sshdReads);
    expect(await reads("alice", "authorized_keys.claude-rc")).toBe("missing");
    expect(fake.calls).toContain("sshdEffective alice");
  });
});

describe("the agents of the instances and the ssh config", () => {
  const agentOf = (id: string) => join(dir, id, "agent.sock");
  const target = { id: "router", account: "admin", address: "192.168.1.1" };
  /** The node runs as root, and so does the instance `root`. */
  const asRoot: Partial<LinuxSshParts> = { ownUid: () => 0 };

  test("only an instance with SSH requests that runs as the account of the node gets an agent", async () => {
    const sudoOnly = "aaaaaaaaaaaa";
    const { ssh } = build(
      [instance(ID1, true, "root"), instance(ID2, true, "alice"), instance(sudoOnly, false, "root", true)],
      {},
      asRoot,
    );
    await ssh.start();
    expect(statSync(agentOf(ID1)).mode & 0o777).toBe(0o600);
    expect(chowns.filter(([path, uid]) => path.includes(".stage") && uid === 0)).toHaveLength(3);
    expect(existsSync(agentOf(ID2))).toBe(false);
    expect(existsSync(socketOf(ID2))).toBe(true);
    expect(existsSync(agentOf(sudoOnly))).toBe(false);
    await ssh.stop();
    expect(existsSync(agentOf(ID1))).toBe(false);
  });

  test("in user scope each instance runs as the account of the node", async () => {
    const { ssh } = build([instance(ID1, true)], { cfg: { ...cfg, scope: "user" } });
    await ssh.start();
    expect(existsSync(agentOf(ID1))).toBe(true);
    await ssh.stop();
  });

  test("the agent follows the switch of the instance, and it is gone before the hub hears of the end", async () => {
    const events = newNodeBus();
    const seen: [string, boolean][] = [];
    onNodeEvent(events, (event) => seen.push([event.type, existsSync(agentOf(ID1))]));
    const { ssh } = build([instance(ID1, false, "root")], { events }, asRoot);
    await ssh.start();
    expect(existsSync(agentOf(ID1))).toBe(false);
    await ssh.instances.update?.(ID1, { sshRequests: true });
    expect(existsSync(agentOf(ID1))).toBe(true);
    await ssh.instances.update?.(ID1, { sudoRequests: true });
    expect(existsSync(agentOf(ID1))).toBe(true);
    await ssh.instances.update?.(ID1, { sshRequests: false });
    expect(existsSync(agentOf(ID1))).toBe(false);
    expect(seen).toEqual([["ssh.instance-off", false]]);
    await ssh.stop();
  });

  test("an agent that cannot start is one line, and the control socket still opens", async () => {
    const { ssh } = build(
      [instance(ID1, true, "root")],
      {},
      {
        ...asRoot,
        createInstanceAgent: () => ({
          start: () => Promise.reject(new Error("no socket")),
          stop: () => Promise.resolve(),
        }),
      },
    );
    await ssh.start();
    expect(existsSync(socketOf(ID1))).toBe(true);
    expect(logged).toEqual([`ssh agent of ${ID1}: cannot start: no socket`]);
    await ssh.stop();
  });

  test("an agent that could not start gets another try at the next sync, and only then", async () => {
    let starts = 0;
    const { ssh } = build(
      [instance(ID1, true, "root")],
      {},
      {
        ...asRoot,
        createInstanceAgent: () => ({
          start: () => (++starts === 1 ? Promise.reject(new Error("no socket")) : Promise.resolve("agent.sock")),
          stop: () => Promise.resolve(),
        }),
      },
    );
    await ssh.start();
    expect(starts).toBe(1);
    await ssh.instances.update?.(ID1, { sshRequests: true });
    expect(starts).toBe(2);
    await ssh.instances.update?.(ID1, { sshRequests: true });
    expect(starts).toBe(2);
    await ssh.stop();
  });

  /** Config files that only record. `gate` holds each write. */
  function recorder(gate: Promise<void> = Promise.resolve()) {
    const made: string[] = [];
    const clientConfig: LinuxSshParts["clientConfig"] = {
      apply: (targets) => {
        made.push(`apply ${targets.map(({ id }) => id).join(",")}`);
        return gate;
      },
      remove: () => {
        made.push("remove");
        return gate;
      },
    };
    return { made, parts: { clientConfig } };
  }

  test("the config follows each list of targets, and nothing is written before the first one", async () => {
    const { made, parts } = recorder();
    const { ssh } = build([], {}, parts);
    await ssh.start();
    expect(made).toEqual([]);
    ssh.ssh.broker.setTargets([target]);
    ssh.ssh.broker.setTargets([]);
    expect(made).toEqual(["apply router", "apply "]);
    await ssh.stop();
  });

  test("with install_ssh_config = false the start removes the files, and a list writes nothing", async () => {
    const { made, parts } = recorder();
    const { ssh } = build([], { cfg: { ...cfg, installSshConfig: false } }, parts);
    expect(made).toEqual([]);
    await ssh.start();
    ssh.ssh.broker.setTargets([target]);
    expect(made).toEqual(["remove"]);
    await ssh.stop();
  });

  test("the stop waits for a write that runs, but not for one that hangs", async () => {
    const gate = Promise.withResolvers<undefined>();
    const slow = build([], {}, recorder(gate.promise.then(() => {})).parts).ssh;
    await slow.start();
    slow.ssh.broker.setTargets([target]);
    let stopped = false;
    const stopping = slow.stop().then(() => (stopped = true));
    await Bun.sleep(20);
    expect(stopped).toBe(false);
    gate.resolve(undefined);
    await stopping;

    const hung = build([], {}, recorder(new Promise(() => {})).parts).ssh;
    await hung.start();
    hung.ssh.broker.setTargets([target]);
    const began = performance.now();
    await hung.stop();
    expect(performance.now() - began).toBeLessThan(3000);
  });
});
