import type { MiddlewareHandler } from "hono";
import { describe, expect, test } from "bun:test";
import { trustedNetworkUserAuth } from "../../src/auth/trustednetwork";
import { TrustedNetworkGate } from "../../src/auth/TrustedNetworkGate";
import type { Config } from "../../src/config/parse";
import type { Instances } from "../../src/instances/types";
import { testHubApp } from "../wiring";

const PUBLIC = "http://100.100.1.2:8080";
const cfg = { publicUrl: PUBLIC, port: 8080, roots: [], hosts: [] } as unknown as Config;
const instances = { list: () => Promise.resolve([]), start: () => Promise.resolve({}) } as unknown as Instances;

function hubApp(peer: string) {
  const gate = new TrustedNetworkGate({ trustedPeers: ["127.0.0.0/8", "100.64.0.0/10"] }, cfg, () => peer);
  const userAuth = trustedNetworkUserAuth(gate);
  const staticHandler: MiddlewareHandler = (context) => Promise.resolve(context.text("index"));
  return testHubApp({ sshUsable: () => Promise.resolve(true), cfg, instances, userAuth, staticHandler });
}

const HOST = { host: "100.100.1.2:8080" };

describe("trusted-network login", () => {
  test("a trusted peer is the admin user, and /me says that there is no login", async () => {
    const response = await hubApp("100.100.1.2").request(`${PUBLIC}/api/me`, { headers: HOST });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sub: "trusted-network",
      name: "Trusted network",
      username: "trusted-network",
      role: "admin",
      noLogin: true,
    });
  });

  test("the admin routes are open to a trusted peer", async () => {
    const response = await hubApp("127.0.0.1").request(`${PUBLIC}/api/hosts`, { headers: HOST });
    expect(response.status).toBe(200);
  });

  test("an untrusted peer gets 403 JSON on the API and 403 text on a page", async () => {
    const app = hubApp("203.0.113.9");
    const api = await app.request(`${PUBLIC}/api/me`, { headers: HOST });
    expect(api.status).toBe(403);
    expect(((await api.json()) as { error: string }).error).toContain("203.0.113.9 is not in user_auth.trusted_peers");
    const page = await app.request(`${PUBLIC}/`, { headers: HOST });
    expect(page.status).toBe(403);
    expect(await page.text()).toContain('user_auth.mode = "trusted-network"');
  });

  test("a forwarded request from loopback is refused", async () => {
    const response = await hubApp("127.0.0.1").request(`${PUBLIC}/api/me`, {
      headers: { ...HOST, "x-forwarded-for": "203.0.113.9" },
    });
    expect(response.status).toBe(403);
  });

  test("a write from another origin is still refused by the CSRF check", async () => {
    const response = await hubApp("127.0.0.1").request(`${PUBLIC}/api/hosts/local`, {
      method: "PATCH",
      headers: { ...HOST, "content-type": "application/json", origin: "http://evil.example.com" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden origin" });
  });

  test("/auth has no routes and /healthz needs no check", async () => {
    const app = hubApp("203.0.113.9");
    expect((await app.request(`${PUBLIC}/healthz`)).status).toBe(200);
    expect((await app.request(`${PUBLIC}/auth/login`, { headers: HOST })).status).toBe(403);
  });
});
