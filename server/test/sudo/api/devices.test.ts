import { describe, expect, test } from "bun:test";
import type { UserAuthStrategy } from "../../../src/auth/user";
import type { Config } from "../../../src/config/parse";
import type { Instances } from "../../../src/instances/types";
import { deviceId, fingerprint, shortFingerprint } from "../../../src/sudo/hub/change";
import { publicChange } from "../../../src/sudo/hub/changeView";
import {
  CHANGE_WAITS,
  ChangeRefused,
  NO_SUDO_NODES,
  NO_SUCH_CHANGE,
  NOT_ENROLLED,
  NOT_FOR_THIS_CHANGE,
  NOTHING_MISSING,
  UNKNOWN_CHANGE,
} from "../../../src/sudo/hub/SudoChangeService";
import type { AddInput, SudoChangeService } from "../../../src/sudo/hub/SudoChangeService";
import type { ChangeRecord } from "../../../src/sudo/hub/SudoDeviceStore";
import type { SudoService } from "../../../src/sudo/hub/SudoService";
import { NOT_A_TICKET } from "../../../src/sudo/hub/ticket";
import { testHubApp } from "../../wiring";

const cfg = {
  mode: "hub",
  name: "h",
  port: 1,
  host: "x",
  publicUrl: "https://h.example",
  roots: ["/tmp"],
  hosts: [],
  stateDir: "/tmp/sudo-device-routes",
} as unknown as Config;
const stub = new Proxy({}, { get: () => () => Promise.resolve({}) }) as never;
const instances = { list: () => Promise.resolve([]) } as unknown as Instances;

/** Role from the header `x-role`. No header: no session. */
const byHeader: UserAuthStrategy = {
  middleware: async (context, next) => {
    const role = context.req.header("x-role");
    if (!role) return context.json({ error: "unauthenticated" }, 401);
    context.set("user" as never, { sub: "u1", name: "Ann", username: "ann", role } as never);
    await next();
    return undefined;
  },
};

const KEY = {
  crv: "P-256",
  kty: "EC",
  // eslint-disable-next-line id-length -- `x` is the member name that the JWK format defines
  x: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
  // eslint-disable-next-line id-length -- `y` is the member name that the JWK format defines
  y: "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI",
} as const;
const KID = deviceId(KEY);
/** The kid that the fake `beginRemove` refuses as the last signer of a node. */
const LAST_KID = "d-00000000000000aa";
const TICKET = "eyJ0.c2VjcmV0LXRpY2tldA.c2ln";

/** A stored change that holds its ticket, so that a route that gives it out must leave the ticket behind. */
function storedChange(op: "device-add" | "device-remove"): ChangeRecord {
  return {
    id: "c1",
    op,
    device: op === "device-add" ? { kid: KID, name: "Pixel", approver: "ann", key: KEY } : { kid: KID },
    nodes: ["aihub"],
    hosts: { local: "aihub" },
    nonce: "N",
    exp: 1,
    createdAt: 1,
    by: "ann",
    state: "pending",
    perNode: { local: "waiting" },
    ticket: TICKET,
  };
}

/** The refusal of the fake `beginAdd` for each name. */
const ADD_REFUSALS: Partial<Record<string, string>> = {
  waits: CHANGE_WAITS,
  "no-nodes": NO_SUDO_NODES,
  "bad-key": "the key is not a P-256 public key",
  "": "the name is empty",
};

/** The error of the fake `approve` for each ticket. Others are for another change. */
const APPROVE_ERRORS: Partial<Record<string, string>> = {
  "late.b.c": UNKNOWN_CHANGE,
  "nope.b.c": NO_SUCH_CHANGE,
  "x.y": NOT_A_TICKET,
  "nokey.b.c": "no node trusts the key d-0000000000000000",
};

interface Fake {
  adds: { input: AddInput; by: string }[];
  removes: { kid: string; by: string }[];
  catchUps: { kid: string; by: string }[];
  approvals: { id: string; ticket: string; source?: string }[];
  denies: { id: string; by: string }[];
}

function fakeChanges(fake: Fake): SudoChangeService {
  return {
    listen: () => () => {},
    overview: () => ({
      devices: [],
      pinned: [],
      changes: [publicChange(storedChange("device-add"))],
      nodes: { local: { authentik: false, devices: 1, node: "aihub" }, pi: null },
    }),
    beginAdd: (input: AddInput, by: string) => {
      fake.adds.push({ input, by });
      if (input.name === "boom") return Promise.reject(new Error("the store is broken"));
      const refusal = ADD_REFUSALS[input.name];

      return refusal === undefined
        ? Promise.resolve(storedChange("device-add"))
        : Promise.reject(new ChangeRefused(refusal));
    },
    beginCatchUp: (kid: string, by: string) => {
      fake.catchUps.push({ kid, by });
      if (kid === KID) return Promise.resolve(storedChange("device-add"));
      if (kid === LAST_KID) return Promise.reject(new ChangeRefused(NOTHING_MISSING));

      return Promise.reject(new ChangeRefused(NOT_ENROLLED));
    },
    beginRemove: (kid: string, by: string) => {
      fake.removes.push({ kid, by });

      if (kid === LAST_KID) return Promise.reject(new ChangeRefused("the removal would leave pi with no signer", true));

      return kid === KID
        ? Promise.resolve(storedChange("device-remove"))
        : Promise.reject(new ChangeRefused("not a device id"));
    },
    approve: (id: string, ticket: string, source?: string) => {
      fake.approvals.push({ id, ticket, source });
      if (ticket === "a.b.c") return Promise.resolve({ ok: true });
      const error = APPROVE_ERRORS[ticket] ?? NOT_FOR_THIS_CHANGE;

      return Promise.resolve({ ok: false, error });
    },
    deny: (id: string, by: string) => {
      fake.denies.push({ id, by });
      return Promise.resolve(id === "c1");
    },
  } as unknown as SudoChangeService;
}

function setup() {
  const fake: Fake = { adds: [], removes: [], catchUps: [], approvals: [], denies: [] };
  const sudo = { listen: () => () => {}, list: () => [], requests: () => [] } as unknown as SudoService;

  const build = (withService: boolean) =>
    testHubApp({
      sshUsable: () => Promise.resolve(true),
      cfg,
      instances,
      userAuth: byHeader,
      cloner: stub,
      update: stub,
      latest: stub,
      releaseList: stub,
      updates: stub,
      history: stub,
      updateLog: stub,
      presence: { list: () => [] },
      ...(withService ? { sudo, sudoChanges: fakeChanges(fake) } : {}),
      cli: {
        issuer: "https://i",
        clientId: "c",
        auth: byHeader.middleware,
        makeClient: stub,
        enrollment: { hubKeys: [] },
      },
    });

  return { app: build(true), bare: build(false), fake };
}

const send = (method: string, role: string, body?: unknown): RequestInit => ({
  method,
  headers: { "x-role": role, "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

/** Each route with a body that it takes, for the role and the no-service checks. */
const ROUTES: [string, string, unknown][] = [
  ["GET", "/api/sudo/devices", undefined],
  ["POST", "/api/sudo/devices", { name: "Pixel", key: KEY }],
  ["DELETE", `/api/sudo/devices/${KID}`, undefined],
  ["POST", `/api/sudo/devices/${KID}/catch-up`, undefined],
  ["POST", "/api/sudo/devices/changes/c1/device-ticket", { ticket: "a.b.c" }],
  ["POST", "/api/sudo/devices/changes/c1/deny", undefined],
];

describe("sudo device routes: roles", () => {
  test.each(ROUTES)("%s %s needs the admin role", async (method, url, body) => {
    const { app, fake } = setup();

    for (const role of ["read", "write"]) expect((await app.request(url, send(method, role, body))).status).toBe(403);

    expect(fake).toEqual({ adds: [], removes: [], catchUps: [], approvals: [], denies: [] });
  });

  test.each(ROUTES)("%s %s is on the CLI API too", async (method, url, body) => {
    const { app } = setup();
    const res = await app.request(`/cli${url}`, send(method, "admin", body));
    expect(res.status).toBeLessThan(300);
  });

  test.each(ROUTES)("%s %s gives 404 without sudo", async (method, url, body) => {
    const { bare } = setup();
    const res = await bare.request(url, send(method, "admin", body));
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("sudo approval is not set up on the hub");
  });
});

describe("GET /api/sudo/devices", () => {
  test("gives the devices, the changes without a ticket and the signers of each node", async () => {
    const { app } = setup();
    const res = await app.request("/api/sudo/devices", send("GET", "admin"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(TICKET);
    expect(JSON.parse(text)).toMatchObject({
      devices: [],
      changes: [{ id: "c1", nonce: "N", fingerprint: fingerprint(KEY) }],
      nodes: { local: { authentik: false, devices: 1, node: "aihub" }, pi: null },
    });
  });
});

describe("POST /api/sudo/devices", () => {
  test("begins an add and gives 201 with the change, its fingerprints and no ticket", async () => {
    const { app, fake } = setup();
    const res = await app.request(
      "/api/sudo/devices",
      send("POST", "admin", { name: "Pixel", approver: "bob", key: KEY }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    // The nonce is the request that a device signs to approve the change.
    expect(body).toMatchObject({ id: "c1", op: "device-add", state: "pending", nonce: "N" });
    expect(body.fingerprint).toBe(fingerprint(KEY));
    expect(body.shortFingerprint).toBe(shortFingerprint(fingerprint(KEY)));
    expect(body).not.toHaveProperty("ticket");
    expect(fake.adds).toEqual([{ input: { name: "Pixel", approver: "bob", key: KEY }, by: "ann" }]);
  });

  test("the approver is the admin when the body has none", async () => {
    const { app, fake } = setup();
    await app.request("/api/sudo/devices", send("POST", "admin", { name: "Pixel", key: KEY }));
    expect(fake.adds[0]?.input.approver).toBe("ann");
  });

  test.each([
    ["bad-key", 400, "the key is not a P-256 public key"],
    ["", 400, "the name is empty"],
    ["waits", 409, CHANGE_WAITS],
    ["no-nodes", 422, NO_SUDO_NODES],
  ])("the refusal for the name %p gives %p", async (name, status, error) => {
    const { app } = setup();
    const res = await app.request("/api/sudo/devices", send("POST", "admin", { name, key: KEY }));
    expect(res.status).toBe(status);
    expect(await errorOf(res)).toBe(error);
  });

  test.each([
    [{ key: KEY }],
    [{ name: 5, key: KEY }],
    [{ name: "Pixel" }],
    [{ name: "Pixel", key: "jwk" }],
    [{ name: "Pixel", key: null }],
    [{ name: "Pixel", approver: 5, key: KEY }],
  ])("a body of the wrong shape gives 400 and begins nothing: %p", async (body) => {
    const { app, fake } = setup();
    expect((await app.request("/api/sudo/devices", send("POST", "admin", body))).status).toBe(400);
    expect(fake.adds).toEqual([]);
  });

  test("another failure is a server error", async () => {
    const { app } = setup();
    expect((await app.request("/api/sudo/devices", send("POST", "admin", { name: "boom", key: KEY }))).status).toBe(
      500,
    );
  });
});

describe("DELETE /api/sudo/devices/:kid", () => {
  test("begins a removal and gives 201 with the change and no ticket", async () => {
    const { app, fake } = setup();
    const res = await app.request(`/api/sudo/devices/${KID}`, send("DELETE", "admin"));
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ id: "c1", op: "device-remove", device: { kid: KID }, nonce: "N" });
    expect(body).not.toHaveProperty("ticket");
    expect(fake.removes).toEqual([{ kid: KID, by: "ann" }]);
  });

  test("a removal that would leave a node with no signer gives 409 with the reason", async () => {
    const { app } = setup();
    const res = await app.request(`/api/sudo/devices/${LAST_KID}`, send("DELETE", "admin"));
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("the removal would leave pi with no signer");
  });

  test("a kid that is not a device id gives 400", async () => {
    const { app } = setup();
    const res = await app.request("/api/sudo/devices/nope", send("DELETE", "admin"));
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("not a device id");
  });
});

describe("POST /api/sudo/devices/:kid/catch-up", () => {
  test("begins an add for the nodes that miss the device: 201 with the change and no ticket", async () => {
    const { app, fake } = setup();
    const res = await app.request(`/api/sudo/devices/${KID}/catch-up`, send("POST", "admin"));

    expect(res.status).toBe(201);
    expect(JSON.stringify(await res.json())).not.toContain(TICKET);
    expect(fake.catchUps).toEqual([{ kid: KID, by: "ann" }]);
  });

  test("a device that no node misses gives 409, and one the hub has not added gives 404", async () => {
    const { app } = setup();
    const none = await app.request(`/api/sudo/devices/${LAST_KID}/catch-up`, send("POST", "admin"));
    const unknown = await app.request("/api/sudo/devices/d-0000000000000001/catch-up", send("POST", "admin"));

    expect([none.status, await errorOf(none)]).toEqual([409, NOTHING_MISSING]);
    expect([unknown.status, await errorOf(unknown)]).toEqual([404, NOT_ENROLLED]);
  });
});

describe("POST /api/sudo/devices/changes/:id/device-ticket", () => {
  const url = "/api/sudo/devices/changes/c1/device-ticket";

  test("approves the change with the ticket: 204", async () => {
    const { app, fake } = setup();
    expect((await app.request(url, send("POST", "admin", { ticket: "a.b.c" }))).status).toBe(204);
    // The route carries a device ticket: the service judges its key.
    expect(fake.approvals).toEqual([{ id: "c1", ticket: "a.b.c", source: "device" }]);
  });

  test("a ticket of a key that no node trusts gives 400 with the reason", async () => {
    const { app } = setup();
    const res = await app.request(url, send("POST", "admin", { ticket: "nokey.b.c" }));
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("no node trusts the key d-0000000000000000");
  });

  test.each([
    ["late.b.c", 409, UNKNOWN_CHANGE],
    ["nope.b.c", 404, NO_SUCH_CHANGE],
    ["x.y", 400, NOT_A_TICKET],
    ["other.b.c", 400, NOT_FOR_THIS_CHANGE],
  ])("the ticket %p gives %p", async (ticket, status, error) => {
    const { app } = setup();
    const res = await app.request(url, send("POST", "admin", { ticket }));
    expect(res.status).toBe(status);
    expect(await errorOf(res)).toBe(error);
  });

  test("a body without a ticket string gives 400 and approves nothing", async () => {
    const { app, fake } = setup();
    expect((await app.request(url, send("POST", "admin", { ticket: 1 }))).status).toBe(400);
    expect(fake.approvals).toEqual([]);
  });
});

describe("POST /api/sudo/devices/changes/:id/deny", () => {
  test("refuses the change as the admin: 204, and 404 for an unknown or finished one", async () => {
    const { app, fake } = setup();
    expect((await app.request("/api/sudo/devices/changes/c1/deny", send("POST", "admin"))).status).toBe(204);
    expect(fake.denies).toEqual([{ id: "c1", by: "ann" }]);
    const res = await app.request("/api/sudo/devices/changes/c9/deny", send("POST", "admin"));
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe(UNKNOWN_CHANGE);
  });
});
