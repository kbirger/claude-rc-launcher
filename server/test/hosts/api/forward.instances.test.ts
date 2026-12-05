import { Hono } from "hono";
import { expect, test } from "bun:test";
import type { Config } from "../../../src/config/parse";
import { forwardingRouter } from "../../../src/dependency-injection/forwarding";
import { createHostClient } from "../../../src/hosts/client";
import type { HostClient } from "../../../src/hosts/client";
import { HostRegistry } from "../../../src/hosts/HostRegistry";

const host = { id: "pi", name: "Pi", url: "https://pi:1", ca: "x" } as never;

test("the host client keeps the response headers", async () => {
  const fetch = (() =>
    Promise.resolve(
      new Response("[]", { headers: { "x-instances-read-at": "T" } }),
    )) as unknown as typeof globalThis.fetch;
  const client = createHostClient(host, () => Promise.resolve("a"), { fetch });
  expect((await client.call("GET", "/api/instances")).headers?.get("x-instances-read-at")).toBe("T");
});

test("forwarding passes the read header of the instance list", async () => {
  const client = {
    call: () => Promise.resolve({ status: 200, body: [], headers: new Headers({ "x-instances-read-at": "T" }) }),
  } as unknown as HostClient;
  const app = new Hono();
  app.route(
    "/",
    forwardingRouter({
      cfg: { name: "hub" } as Config,
      local: new Hono(),
      registry: HostRegistry.memory([host], new Map([["pi", client]])),
    }),
  );
  const res = await app.request("/pi/instances");
  expect(res.headers.get("x-instances-read-at")).toBe("T");
});
