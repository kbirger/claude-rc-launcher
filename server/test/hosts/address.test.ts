import { describe, expect, test } from "bun:test";
import { hostAddressOf } from "../../src/hosts/address";
import type { HostClient } from "../../src/hosts/client";
import { HostRegistry } from "../../src/hosts/HostRegistry";

const registryOf = (urls: Record<string, string>) =>
  HostRegistry.memory(
    Object.entries(urls).map(([id, url]) => ({ id, name: id, url, ca: "pem", auth: { type: "hub_key" as const } })),
    new Map(Object.keys(urls).map((id) => [id, {} as unknown as HostClient])),
  );

describe("hostAddressOf", () => {
  test("is the host name of the URL of the host", () => {
    const registry = registryOf({ nas: "https://nas.example.com:8443", pi: "https://10.0.0.5:8443" });
    expect(hostAddressOf(registry, "nas")).toBe("nas.example.com");
    expect(hostAddressOf(registry, "pi")).toBe("10.0.0.5");
  });

  test("takes the brackets off an IPv6 address", () => {
    expect(hostAddressOf(registryOf({ six: "https://[fd00::5]:8443" }), "six")).toBe("fd00::5");
  });

  test("is undefined for the host local, even when the registry has an entry of that name", () => {
    expect(hostAddressOf(registryOf({ local: "https://10.0.0.9:8443" }), "local")).toBeUndefined();
  });

  test("is undefined for an unknown host", () => {
    expect(hostAddressOf(registryOf({}), "nas")).toBeUndefined();
  });

  test("is undefined when the URL cannot be read", () => {
    expect(hostAddressOf(registryOf({ bad: "not a url" }), "bad")).toBeUndefined();
  });
});
