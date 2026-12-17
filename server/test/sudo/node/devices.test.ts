import type { MiddlewareHandler } from "hono";
import { describe, expect, test } from "bun:test";
import type { Config } from "../../../src/config/parse";
import type { Instances } from "../../../src/instances/types";
import type { ApplyOutcome, ElevateSigners, SignerList, SignerListing } from "../../../src/sudo";
import { SudoBroker } from "../../../src/sudo/node/SudoBroker";
import { newNodeBus } from "../../nodebus";
import { testNodeApp } from "../../wiring";

const cfg = { mode: "node", name: "pi", roots: ["/srv"] } as unknown as Config;
const instances = { list: () => Promise.resolve([]) } as unknown as Instances;

const auth: MiddlewareHandler = async (context, next) => {
  if (context.req.header("authorization") !== "Bearer ok") return context.json({ error: "unauthorized" }, 401);
  await next();
  return undefined;
};

const headers = { authorization: "Bearer ok", "content-type": "application/json" };
const list: SignerList = {
  node: "pi",
  authentik: true,
  devices: [{ kid: "k1", name: "Phone", approver: "alice", fingerprint: "SHA256:abc" }],
};

function setup(signers: ElevateSigners | undefined) {
  const events = newNodeBus();
  const app = testNodeApp({
    cfg,
    instances,
    auth,
    sudo: { events, broker: new SudoBroker({ events }), ...(signers ? { signers } : {}) },
    sshUsable: () => Promise.resolve(true),
  });

  return {
    get: (withAuth = true) => app.request("/api/sudo/signers", withAuth ? { headers } : {}),
    apply: (body: unknown, withAuth = true) =>
      app.request("/api/sudo/devices/apply", {
        method: "POST",
        headers: withAuth ? headers : { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
}

function fake(outcome: ApplyOutcome, listed: SignerListing = { kind: "signers", list }) {
  const tickets: string[] = [];
  const signers: ElevateSigners = {
    list: () => Promise.resolve(listed),
    apply: (ticket) => {
      tickets.push(ticket);
      return Promise.resolve(outcome);
    },
  };

  return { signers, tickets };
}

describe("sudo node routes for signers", () => {
  test("GET /signers gives the list", async () => {
    const response = await setup(fake({ result: "applied" }).signers).get();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(list);
  });

  test("GET /signers gives 404 when the node has no sudo or no signers", async () => {
    const none = await setup(
      fake({ result: "applied" }, { kind: "none", reason: "the helper is not set up" }).signers,
    ).get();

    expect(none.status).toBe(404);
    expect(await none.json()).toEqual({ error: "the helper is not set up" });
    expect((await setup(undefined).get()).status).toBe(404);
  });

  test("GET /signers gives 503 when the helper cannot answer now", async () => {
    const listed: SignerListing = { kind: "unavailable", reason: "elevate.json is locked by another process" };
    const response = await setup(fake({ result: "applied" }, listed).signers).get();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "elevate.json is locked by another process" });
  });

  test("POST /devices/apply passes the mark of a final refusal", async () => {
    const response = await setup(fake({ error: "ticket: expired", refused: true }).signers).apply({ ticket: "a.b.c" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: "ticket: expired", refused: true });
  });

  test("POST /devices/apply gives the outcome, also an error, with status 200", async () => {
    const applied = fake({ result: "applied" });
    const response = await setup(applied.signers).apply({ ticket: "a.b.c" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: "applied" });
    expect(applied.tickets).toEqual(["a.b.c"]);

    const failed = await setup(fake({ error: "ticket expired" }).signers).apply({ ticket: "a.b.c" });
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({ error: "ticket expired" });
  });

  test("POST /devices/apply refuses a bad ticket with 400 and runs nothing", async () => {
    const { signers, tickets } = fake({ result: "applied" });
    const node = setup(signers);

    expect((await node.apply({})).status).toBe(400);
    expect((await node.apply({ ticket: "" })).status).toBe(400);
    expect((await node.apply({ ticket: 5 })).status).toBe(400);
    expect((await node.apply({ ticket: "no-dots" })).status).toBe(400);
    expect((await node.apply({ ticket: "a.b" })).status).toBe(400);
    expect((await node.apply({ ticket: "a.b.c d" })).status).toBe(400);
    expect((await node.apply({ ticket: "a.b.c\n--flag" })).status).toBe(400);
    expect((await node.apply({ ticket: `a.b.${"c".repeat(16_384)}` })).status).toBe(400);
    expect(tickets).toEqual([]);
  });

  test("POST /devices/apply gives 404 on a node without signers", async () => {
    expect((await setup(undefined).apply({ ticket: "t" })).status).toBe(404);
  });

  test("both routes need the node authentication", async () => {
    const node = setup(fake({ result: "applied" }).signers);

    expect((await node.get(false)).status).toBe(401);
    expect((await node.apply({ ticket: "t" }, false)).status).toBe(401);
  });
});
