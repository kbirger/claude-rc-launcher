import { expect, test } from "bun:test";
import type { Config } from "../../../src/config/parse";
import { instancesApi } from "../../../src/instances/api/instances";
import type { Instances } from "../../../src/instances/types";

test("GET /instances answers from the given list, with no parent app", async () => {
  const router = instancesApi({
    cfg: { roots: [] } as Partial<Config> as Config,
    instances: {} as Partial<Instances> as Instances,
    sshUsable: () => Promise.resolve(false),
    starter: { start: () => Promise.reject(new Error("no start in this test")) },
    list: { read: () => Promise.resolve({ readAt: "2026-01-01T00:00:00.000Z", instances: [] }) },
  });
  const response = await router.request("/instances");

  expect(response.status).toBe(200);
  expect(response.headers.get("x-instances-read-at")).toBe("2026-01-01T00:00:00.000Z");
  expect(await response.json()).toEqual([]);
});
