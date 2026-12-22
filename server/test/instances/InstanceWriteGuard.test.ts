import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import { onError } from "../../src/app";
import type { Config } from "../../src/config/parse";
import { InstanceWriteGuard, RunAsPolicy } from "../../src/instances";
import type { Instances } from "../../src/instances/types";
import { actStore } from "../../src/roles";
import { testInstanceApi } from "../wiring";

const ROOT_ID = "0123456789ab";
const OWN_ID = "ba9876543210";
const rootInstance = { id: ROOT_ID, path: "/srv/r", name: "r", state: "active", startedAt: null, user: "root" };
const ownInstance = { id: OWN_ID, path: "/srv/k", name: "k", state: "active", startedAt: null };
const paused: string[] = [];
const instances = {
  list: () => Promise.resolve([rootInstance, ownInstance]),
  memory: () => Promise.resolve(new Map()),
  pause: (id: string) => {
    paused.push(id);
    return Promise.resolve();
  },
} as unknown as Instances;
const post = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };

function api(allowedRunAs: Config["allowedRunAs"]) {
  const cfg = { mode: "node", name: "n", roots: ["/srv"], serviceUser: "kirill", allowedRunAs } as unknown as Config;
  const app = new Hono();
  app.onError(onError);
  app.route("/", testInstanceApi({ cfg, instances, sshUsable: () => Promise.resolve(true) }));
  return app;
}

describe("writes to an existing instance", () => {
  test("a write to an instance outside the ceiling is refused before its route runs", async () => {
    paused.length = 0;
    const response = await api(["kirill"]).request(`/instances/${ROOT_ID}/pause`, post);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "run-as not allowed on this node" });
    expect(paused).toEqual([]);
  });

  test("a root node without allowed_run_as allows writes to every instance, as before", async () => {
    expect((await api("any").request(`/instances/${ROOT_ID}/pause`, post)).status).toBe(204);
  });

  test("an instance of the service user is written as before", async () => {
    expect((await api(["kirill"]).request(`/instances/${OWN_ID}/pause`, post)).status).toBe(204);
  });

  test("an instance whose account is in the ceiling but not on the person's list is refused", async () => {
    const app = api(["kirill", "root"]);
    const status = await actStore.run(
      { sub: "8f1c", role: "admin", runAs: [] },
      async () => (await app.request(`/instances/${ROOT_ID}/pause`, post)).status,
    );

    expect(status).toBe(403);
  });

  test("reads are not limited", async () => {
    const response = await api(["kirill"]).request("/instances");

    expect(response.status).toBe(200);
    expect(((await response.json()) as unknown[]).length).toBe(2);
  });
});

describe("InstanceWriteGuard", () => {
  test("an unknown id passes, so its route answers 404", async () => {
    const guard = new InstanceWriteGuard(
      instances,
      new RunAsPolicy({ ceiling: [], serviceUser: "x" }, () => undefined),
      "x",
    );

    let thrown: unknown;
    await guard.checkWrite("ffffffffffff").catch((error: unknown) => {
      thrown = error;
    });
    expect(thrown).toBeUndefined();
  });
});
