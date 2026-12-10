import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import { TrustedNetworkGate } from "../../src/auth/TrustedNetworkGate";

const PEERS = ["127.0.0.0/8", "::1", "100.64.0.0/10"];
const SITE = { publicUrl: "http://box.tail1234.ts.net:8080", port: 8080 };

/** Runs the gate on one request and answers with its refusal, or `pass`. */
async function check(headers: Record<string, string>, peer: string | null = "100.100.1.2"): Promise<string> {
  const gate = new TrustedNetworkGate({ trustedPeers: PEERS }, SITE, () => peer ?? undefined);
  const app = new Hono();
  app.get("*", (context) => context.text(gate.check(context)?.reason ?? "pass"));
  const response = await app.request("http://ignored/x", { headers });
  return await response.text();
}

const HOST = { host: "box.tail1234.ts.net:8080" };

describe("TrustedNetworkGate", () => {
  test("a trusted peer that names the public host passes", async () => {
    expect(await check(HOST)).toBe("pass");
    expect(await check({ host: "BOX.tail1234.ts.net:8080" })).toBe("pass");
  });

  test("a loopback name with the listen port passes", async () => {
    expect(await check({ host: "localhost:8080" }, "127.0.0.1")).toBe("pass");
    expect(await check({ host: "127.0.0.1:8080" }, "::ffff:127.0.0.1")).toBe("pass");
    expect(await check({ host: "[::1]:8080" }, "::1")).toBe("pass");
  });

  test("an untrusted or unknown peer is refused", async () => {
    expect(await check(HOST, "203.0.113.9")).toBe("the address 203.0.113.9 is not in user_auth.trusted_peers");
    expect(await check(HOST, "192.168.1.5")).toBe("the address 192.168.1.5 is not in user_auth.trusted_peers");
    expect(await check(HOST, null)).toBe("the address of the caller is not in user_auth.trusted_peers");
  });

  test("a request through a proxy or a tunnel is refused, even from loopback", async () => {
    for (const name of [
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-real-ip",
      "via",
      "cf-connecting-ip",
      "tailscale-funnel-request",
    ])
      expect(await check({ ...HOST, [name]: "1.2.3.4" }, "127.0.0.1")).toBe(
        `the request came through a proxy (${name} header)`,
      );
  });

  test("a Host that does not name this hub is refused (DNS rebinding)", async () => {
    const refused = "the Host header does not name this hub (use public_url)";
    expect(await check({ host: "evil.example.com:8080" }, "127.0.0.1")).toBe(refused);
    expect(await check({ host: "localhost:9999" }, "127.0.0.1")).toBe(refused);
    expect(await check({ host: "box.tail1234.ts.net" })).toBe(refused);
  });
});
