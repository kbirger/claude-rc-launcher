import { describe, expect, test } from "bun:test";
import { cidrContains, netWithin } from "../../src/shared/ipnet";

describe("cidrContains", () => {
  test("exact, /24, IPv6, mapped IPv4", () => {
    expect(cidrContains(["127.0.0.1"], "127.0.0.1")).toBe(true);
    expect(cidrContains(["127.0.0.1"], "127.0.0.2")).toBe(false);
    expect(cidrContains(["10.0.0.0/24"], "10.0.0.200")).toBe(true);
    expect(cidrContains(["10.0.0.0/24"], "10.0.1.1")).toBe(false);
    expect(cidrContains(["fd00::/8"], "fd12::1")).toBe(true);
    expect(cidrContains(["fd00::/8"], "fe80::1")).toBe(false);
    expect(cidrContains(["::1"], "::1")).toBe(true);
    expect(cidrContains(["10.0.0.0/24"], "::ffff:10.0.0.9")).toBe(true);
    expect(cidrContains(["::ffff:10.0.0.9"], "10.0.0.9")).toBe(true);
  });
  test("malformed entries or addresses never match", () => {
    expect(cidrContains(["nonsense", "10.0.0.0/99", "10.0.0.0/-1", "/8", ""], "10.0.0.1")).toBe(false);
    expect(cidrContains(["0.0.0.0/0"], "garbage")).toBe(false);
  });
});

describe("netWithin", () => {
  test("an address or a narrower net inside a range is within", () => {
    expect(netWithin("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
    expect(netWithin("10.1.0.0/16", ["10.0.0.0/8"])).toBe(true);
    expect(netWithin("10.0.0.0/8", ["10.0.0.0/8"])).toBe(true);
    expect(netWithin("fd7a:115c:a1e0::/48", ["fc00::/7"])).toBe(true);
    expect(netWithin("::1", ["::1/128"])).toBe(true);
  });

  test("a wider net, another family, or malformed input is not within", () => {
    expect(netWithin("10.0.0.0/7", ["10.0.0.0/8"])).toBe(false);
    expect(netWithin("0.0.0.0/0", ["10.0.0.0/8"])).toBe(false);
    expect(netWithin("::/0", ["fc00::/7"])).toBe(false);
    expect(netWithin("8.8.8.8", ["10.0.0.0/8", "fc00::/7"])).toBe(false);
    expect(netWithin("nope", ["10.0.0.0/8"])).toBe(false);
  });
});
