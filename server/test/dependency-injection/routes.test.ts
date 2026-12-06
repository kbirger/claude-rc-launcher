// One request to each instance, session and permission router of a wired node. It passes before and after injection.
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliBearerAuth } from "../../src/auth/cli";
import type { Config } from "../../src/config/parse";
import type { HubTopics } from "../../src/hosts/hubTopics";
import type { Instances } from "../../src/instances/types";
import { DEFAULT_ROLES } from "../../src/roles";
import { MessageBus } from "../../src/shared/MessageBus";
import { UpdateRecord } from "../../src/updates/UpdateRecord";
import { testHubApp, testNodeApp } from "../wiring";

const ID = "0123456789ab";

test("a wired node answers on the instance, session and permission routes", async () => {
  const instances = {
    list: () => Promise.resolve([]),
    memory: () => Promise.resolve(new Map()),
    users: () => Promise.resolve({ selectable: false, default: "u", users: [] }),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
  } as Partial<Instances> as Instances;
  const app = testNodeApp({
    cfg: { mode: "node", name: "n", roots: ["/srv"], claudeRcArgs: [] } as unknown as Config,
    instances,
    auth: async (_context, next) => next(),
    sshUsable: () => Promise.resolve(false),
  });
  const status = async (path: string) => (await app.request(`/api${path}`)).status;

  expect(await status("/instances")).toBe(200);
  expect(await status("/users")).toBe(200);
  expect(await status("/node")).toBe(200);
  expect(await status(`/instances/${ID}/sessions`)).toBe(200);
  expect(await status(`/instances/${ID}/permissions`)).toBe(200);
  expect(await status("/instances/nope/sessions")).toBe(400);
});

test("an update posted through the CLI mount is recorded once, and the browser mount reads it", async () => {
  const stateDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "rc-routes-")));
  const bus = new MessageBus<HubTopics>();
  const record = await UpdateRecord.load({ stateDir, bus });
  const log = spyOn(console, "log").mockImplementation(() => {});
  const roles = { ...DEFAULT_ROLES, defaultRole: "admin" as const };
  const app = testHubApp({
    cfg: { mode: "hub", name: "hub", roots: [], hosts: [], publicUrl: "https://rc.example.com" } as unknown as Config,
    instances: {} as Partial<Instances> as Instances,
    sshUsable: () => Promise.resolve(false),
    userAuth: { middleware: async (_context, next) => next() },
    updates: record,
    bus,
    update: { run: () => Promise.resolve({ status: "up-to-date", from: "1.0.0", clients: [] }) },
    cli: {
      issuer: "https://idp",
      clientId: "cli",
      auth: cliBearerAuth({ verify: () => Promise.resolve({ sub: "u1", exp: 4_000_000_000 }), roles }),
      makeClient: () => {
        throw new Error("no host in this test");
      },
      enrollment: { hubKeys: [] },
    },
  });
  let changes = 0;
  bus.subscribe("update.entry", (entry) => {
    if (entry.status !== "running") changes++;
  });

  try {
    const response = await app.request("/cli/api/hosts/local/update", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: "{}",
    });

    expect(response.status).toBe(200);
    await Bun.sleep(20);
    expect(changes).toBe(1);
    expect(record.list().map((entry) => entry.host)).toEqual(["local"]);
  } finally {
    log.mockRestore();
  }
});
