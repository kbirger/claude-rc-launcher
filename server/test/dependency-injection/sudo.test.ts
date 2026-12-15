// The sudo wiring of the hub: a hub without the `[sudo]` table still takes requests for device tickets.
import { describe, expect, test } from "bun:test";
import type { Config } from "../../src/config/parse";
import type { ServiceWiring } from "../../src/dependency-injection/ssh";
import { createHubSudo, sudoAccessLink } from "../../src/dependency-injection/sudo";
import type { HostClient } from "../../src/hosts";
import type { HostRegistry } from "../../src/hosts/HostRegistry";

const nonce = () =>
  Buffer.from(JSON.stringify({ argv: ["id"], exp: Math.floor(Date.now() / 1000) + 300, rand: "abc" })).toString(
    "base64url",
  );

describe("sudoAccessLink", () => {
  test("is the Access requests page of public_url, without a doubled slash", () => {
    expect(sudoAccessLink({ publicUrl: "https://h.example/" } as Partial<Config> as Config)).toEqual({
      accessLink: "https://h.example/access",
    });
  });

  test("is missing without public_url", () => {
    expect(sudoAccessLink({ publicUrl: "" } as Partial<Config> as Config)).toEqual({});
  });
});

describe("createHubSudo", () => {
  test("a hub with no [sudo] table accepts a request and gives the node the /access link", async () => {
    const calls: { path: string; json: unknown }[] = [];
    const node: HostClient = {
      call: (_method, path, options) => {
        calls.push({ path, json: options?.json });
        return Promise.resolve({ status: 204, body: null });
      },
      stream: () => Promise.reject(new Error("no stream")),
    };
    const hosts = {
      get: (id: string) => (id === "pi" ? { client: node, host: { id: "pi", name: "pi" } } : undefined),
      list: () => [],
    } as Partial<HostRegistry> as HostRegistry;
    const wiring = {
      cfg: { name: "hub", publicUrl: "https://h.example", stateDir: "/nonexistent/sudo-wiring" },
      hosts,
      push: { send: () => Promise.resolve() },
      lister: { list: () => Promise.resolve([]) },
      localSsh: {},
    } as unknown as ServiceWiring;
    const { service } = createHubSudo(wiring);

    service.onNodeEvent("pi", "sudo.request", { requestId: "r1", instanceId: "i1", nonce: nonce() });
    for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));

    expect(calls).toEqual([{ path: "/api/sudo/requests/r1/link", json: { url: "https://h.example/access" } }]);
    expect(service.requests()).toMatchObject([{ nodeId: "pi", link: "https://h.example/access", deviceOnly: false }]);
    service.stop();
  });
});
