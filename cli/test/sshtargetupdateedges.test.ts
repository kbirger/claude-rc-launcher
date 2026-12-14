import { describe, expect, test } from "bun:test";
import { CONFIRM_NODES_SUFFIX } from "../../server/src/ssh/provisioner";
import type { Flags } from "../src/args";
import { HubError } from "../src/hub";
import type { HubClient } from "../src/hub";
import { sshTargetUpdate, SSH_TARGET_UPDATE_USAGE } from "../src/sshtarget";
import { rejection } from "./support";

const TARGET = "/cli/api/ssh/targets/nas";
const STATUS = "GET /cli/api/ssh/status";
const PATCH = `PATCH ${TARGET}`;
const APPROVE = "POST /cli/api/ssh/grants/g1/approve";
const GRANT = { id: "g1", targetId: "nas", state: "pending", maintenance: { action: "sources", toNodes: ["pi"] } };
const WAITS = "target nas: the change waits for the approval of the owner. Nothing has changed yet";
const ROUTER = "the key line on the router stays the same, because Dropbear does not limit a key by address";

const ended = (extra: object) => ({
  id: "g1",
  state: "ended",
  endReason: "done",
  maintenance: { action: "sources", result: "done" },
  ...extra,
});

function rig(routes: Record<string, () => unknown>) {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const out: string[] = [];

  const base: Partial<Record<string, () => unknown>> = {
    [STATUS]: () => ({ setUp: true, method: "passphrase" }),
    ...routes,
  };

  const hub = {
    request: (method: string, path: string, body?: unknown) => {
      const key = `${method} ${path}`;
      calls.push(key);
      bodies[key] = body;
      const route = base[key];
      if (!route) return Promise.reject(new HubError("no route", 404, undefined));

      try {
        return Promise.resolve(route());
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  } as unknown as HubClient;

  const run = (flags: Flags, id = "nas") =>
    sshTargetUpdate({
      id,
      flags,
      hub,
      hubUrl: "https://hub.example",
      readSecret: () => Promise.resolve("pw"),
      out: (line) => out.push(line),
      sleep: () => Promise.resolve(),
    });

  return { calls, bodies, out, run };
}

describe("sshTargetUpdate: checks before any call", () => {
  test("the messages of the checks", async () => {
    const reason = (text: string) => `${SSH_TARGET_UPDATE_USAGE}\n${text}`;
    const id = rig({});
    expect((await rejection(id.run({ node: "pi" }, "Bad Id!"))).message).toBe(reason("the target id is not valid"));
    const none = rig({});
    expect((await rejection(none.run({}))).message).toBe(SSH_TARGET_UPDATE_USAGE);
    const bad = rig({});
    expect((await rejection(bad.run({ node: "pi,Bad Id!" }))).message).toBe(reason("--node must list host ids"));
    const twice = rig({});
    expect((await rejection(twice.run({ node: "pi,vm,pi" }))).message).toBe(
      reason('the node id "pi" is named more than once in --node'),
    );
    expect([id.calls, none.calls, bad.calls, twice.calls]).toEqual([[], [], [], []]);
  });
});

describe("sshTargetUpdate: the change", () => {
  test("the confirmation 409 loses its suffix and names --yes", async () => {
    const rg = rig({
      [PATCH]: () => {
        throw new HubError(`no node address works now${CONFIRM_NODES_SUFFIX}`, 409, undefined);
      },
    });
    const error = await rejection(rg.run({ node: "pi" }));
    expect(error.message).toBe(
      "updating the target failed: no node address works now. Nothing was changed. To go on, run the command again with --yes",
    );
  });

  test("a 409 with another text keeps the text of the hub", async () => {
    const rg = rig({
      [PATCH]: () => {
        throw new HubError("busy", 409, undefined);
      },
    });
    expect((await rejection(rg.run({ node: "pi" }))).message).toBe("updating the target failed: busy");
  });

  test("the status is read first, and the confirm flag goes only with --yes", async () => {
    const rg = rig({ [PATCH]: () => ({}) });
    await rg.run({ node: "pi", yes: true });
    expect(rg.calls).toEqual([STATUS, PATCH]);
    expect(rg.bodies[PATCH]).toEqual({ nodes: ["pi"], confirm: true });
  });

  test("an answer that is not an object prints the list that was sent", async () => {
    const rg = rig({ [PATCH]: () => "ok" });
    await rg.run({ node: "pi,vm" });
    expect(rg.out).toEqual(["target nas nodes: pi, vm"]);
  });

  test("a target that is managed and has the line updated prints it once", async () => {
    const rg = rig({
      [PATCH]: () => ({
        nodes: ["pi"],
        lineUpdated: true,
        managedHost: "h",
        systemType: "dropbear",
        keyFingerprint: "k",
      }),
    });
    await rg.run({ node: "pi" });
    expect(rg.out).toEqual(["target nas nodes: pi", "the key line on the machine was updated"]);
  });

  test("an install line is printed after the two lines that explain it", async () => {
    const rg = rig({ [PATCH]: () => ({ installLine: "LINE", pushed: false }) });
    await rg.run({ node: "pi" });
    expect(rg.out).toEqual([
      "target nas nodes: pi",
      "some nodes could not be told about the change. They get it when they connect again",
      "The key line of the target changed. On the target machine, replace the old line that ends with",
      "claude-rc:nas with this line:",
      "LINE",
    ]);
  });
});

describe("sshTargetUpdate: after a 202", () => {
  const routes = (done: unknown, extra: Record<string, () => unknown> = {}) => ({
    [PATCH]: () => ({ maintenance: GRANT }),
    [APPROVE]: () => done,
    ...extra,
  });

  test("the list comes from the stored target, then from the work, then from --node", async () => {
    const stored = rig(
      routes(
        ended({
          target: { nodes: ["a"], systemType: "linux" },
          maintenance: { action: "sources", result: "done", toNodes: ["b"] },
        }),
      ),
    );
    await stored.run({ node: "pi" });
    expect(stored.out[2]).toBe("target nas nodes: a");
    const work = rig(
      routes(ended({ maintenance: { action: "sources", result: "done", toNodes: ["b"] } }), {
        [`GET ${TARGET}`]: () => ({}),
      }),
    );
    await work.run({ node: "pi" });
    expect(work.out[2]).toBe("target nas nodes: b");
    const given = rig(routes(ended({}), { [`GET ${TARGET}`]: () => ({}) }));
    await given.run({ node: "pi,vm" });
    expect(given.out[2]).toBe("target nas nodes: pi, vm");
  });

  test("the system type is read from the hub when the grant has no target, and a failed read says updated", async () => {
    const read = rig(routes(ended({}), { [`GET ${TARGET}`]: () => ({ systemType: "dropbear" }) }));
    await read.run({ node: "pi" });
    expect(read.out.at(-1)).toBe(ROUTER);
    const lost = rig(routes(ended({})));
    await lost.run({ node: "pi" });
    expect(lost.out.at(-1)).toBe("the key line on the machine was updated");
    const direct = rig(routes(ended({ target: { systemType: "dropbear" } })));
    await direct.run({ node: "pi" });
    expect(direct.calls).not.toContain(`GET ${TARGET}`);
    expect(direct.out.at(-1)).toBe(ROUTER);
  });

  test("a push that failed is told after the key line", async () => {
    const rg = rig(routes(ended({ target: { nodes: ["pi"], systemType: "linux" }, pushed: false })));
    await rg.run({ node: "pi" });
    expect(rg.out).toEqual([
      WAITS,
      "This change needs one approval with the provisioner key.",
      "target nas nodes: pi",
      "the key line on the machine was updated",
      "some nodes could not be told about the change. They get it when they connect again",
    ]);
  });

  test("an unknown unlock method stops with a failure text", async () => {
    const rg = rig(routes(ended({}), { [STATUS]: () => ({ method: "other" }) }));
    const error = await rejection(rg.run({ node: "pi" }));
    expect(error.message).toBe("updating the target failed: SSH access is not set up");
    expect(rg.out).toEqual([WAITS]);
  });

  test("a failed approve names the update", async () => {
    const rg = rig(
      routes(null, {
        [APPROVE]: () => {
          throw new HubError("the run failed", 502, undefined);
        },
      }),
    );
    const error = await rejection(rg.run({ node: "pi" }));
    expect(error.message).toBe("updating the target failed: the run failed");
  });
});
