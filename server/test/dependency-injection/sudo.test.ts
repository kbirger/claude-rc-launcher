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

/** A hub with no `[sudo]` table and one node `pi`, whose signers answer has the given devices. */
function hubWithNode(devices: unknown[]) {
  const calls: { path: string; json: unknown }[] = [];
  const node: HostClient = {
    call: (_method, path, options) => {
      if (path === "/api/sudo/signers")
        return Promise.resolve({ status: 200, body: { node: "pi", authentik: false, devices } });
      calls.push({ path, json: options?.json });
      return Promise.resolve({ status: 204, body: null });
    },
    stream: () => Promise.reject(new Error("no stream")),
  };
  const hosts = {
    get: (id: string) => (id === "pi" ? { client: node, host: { id: "pi", name: "pi" } } : undefined),
    list: () => [{ host: { id: "pi", name: "pi" } }],
  } as Partial<HostRegistry> as HostRegistry;
  const wiring = {
    cfg: { name: "hub", publicUrl: "https://h.example", stateDir: "/nonexistent/sudo-wiring" },
    hosts,
    push: { send: () => Promise.resolve() },
    lister: { list: () => Promise.resolve([]) },
    localSsh: {},
  } as unknown as ServiceWiring;

  return { calls, sudo: createHubSudo(wiring) };
}

const settle = async () => {
  for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
};

describe("createHubSudo", () => {
  test("a hub with no [sudo] table accepts a request of a node with a device and gives the /access link", async () => {
    const { calls, sudo } = hubWithNode([{ kid: "d-0123456789abcdef", name: "Pixel", fingerprint: "ab" }]);
    await sudo.changes.refreshSigners();

    sudo.service.onNodeEvent("pi", "sudo.request", { requestId: "r1", instanceId: "i1", nonce: nonce() });
    await settle();

    expect(calls).toEqual([{ path: "/api/sudo/requests/r1/link", json: { url: "https://h.example/access" } }]);
    expect(sudo.service.requests()).toMatchObject([
      { nodeId: "pi", link: "https://h.example/access", deviceOnly: true },
    ]);
    sudo.stop();
  });

  test("it refuses at once a request of a node without a device", async () => {
    const { calls, sudo } = hubWithNode([]);
    await sudo.changes.refreshSigners();

    sudo.service.onNodeEvent("pi", "sudo.request", { requestId: "r1", instanceId: "i1", nonce: nonce() });
    await settle();

    expect(calls).toEqual([
      {
        path: "/api/sudo/requests/r1/reject",
        json: { reason: "node pi accepts no device tickets and the hub has no authentik" },
      },
    ]);
    expect(sudo.service.requests()).toEqual([]);
    sudo.stop();
  });
});
