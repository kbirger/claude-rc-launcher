import { isIPv4, isIPv6 } from "node:net";

interface Ip {
  version: 4 | 6;
  value: bigint;
}

function parseIp(raw: string): Ip | null {
  if (isIPv4(raw))
    return { version: 4, value: raw.split(".").reduce((total, octet) => (total << 8n) | BigInt(octet), 0n) };
  return isIPv6(raw) ? parseIpv6(raw) : null;
}

/** An address that ends in an IPv4 tail, with the tail written as two hex groups. Other addresses stay as they are. */
function withHexTail(address: string): string | null {
  const lastColon = address.lastIndexOf(":");
  const tail = address.slice(lastColon + 1);
  if (!tail.includes(".")) return address;
  if (!isIPv4(tail)) return null;
  const [first, second, third, fourth] = tail.split(".").map(Number) as [number, number, number, number];
  return `${address.slice(0, lastColon + 1)}${((first << 8) | second).toString(16)}:${((third << 8) | fourth).toString(16)}`;
}

/** The groups of an address that is made of hex groups only, with the `::` filled in by zero groups. */
function groupsOf(address: string): string[] {
  const [head, rest] = address.split("::") as [string, string | undefined];
  const headGroups = head ? head.split(":") : [];
  if (rest === undefined) return headGroups;
  const tailGroups = rest ? rest.split(":") : [];
  return [...headGroups, ...Array<string>(8 - headGroups.length - tailGroups.length).fill("0"), ...tailGroups];
}

function parseIpv6(raw: string): Ip | null {
  const address = withHexTail(raw);
  if (address === null) return null;
  const groups = groupsOf(address);
  if (groups.length !== 8) return null;
  const bits = groups.reduce((group, hex) => (group << 16n) | BigInt(`0x${hex}`), 0n);
  // ::ffff:a.b.c.d is IPv4 in IPv6 clothing
  if (bits >> 32n === 0xffffn) return { version: 4, value: bits & 0xffffffffn };
  return { version: 6, value: bits };
}

type Net = Ip & { bits: number };

const maxBits = (ip: Ip): number => (ip.version === 4 ? 32 : 128);

/** The bits of a written prefix length, or null when the prefix is refused for this address. */
function prefixBits(addr: string, ip: Ip, len: string): number | null {
  if (!/^\d{1,3}$/.test(len)) return null;
  const bits = Number(len);
  // A prefix on a mapped IPv4-in-IPv6 address is ambiguous; reject rather than guess.
  if (bits > maxBits(ip) || (isIPv6(addr) && ip.version === 4)) return null;
  return bits;
}

function parseNet(entry: string): Net | null {
  const [addr, len, ...extra] = entry.split("/") as [string, string | undefined, ...string[]];
  if (extra.length) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const bits = len === undefined ? maxBits(ip) : prefixBits(addr, ip, len);
  return bits === null ? null : { ...ip, bits };
}

/** True if `entry` is an IPv4/IPv6 address or CIDR we can match against. */
export const validPeer = (entry: string) => parseNet(entry) !== null;

/** True if the address or CIDR `entry` lies wholly inside one of the CIDRs of `ranges`. Malformed input is never inside. */
export function netWithin(entry: string, ranges: string[]): boolean {
  const net = parseNet(entry);
  if (!net) return false;
  const max = BigInt(maxBits(net));
  return ranges.some((range) => {
    const outer = parseNet(range);
    if (outer?.version !== net.version || net.bits < outer.bits) return false;
    const shift = max - BigInt(outer.bits);
    return net.value >> shift === outer.value >> shift;
  });
}

/** Exact address or CIDR match; `::ffff:a.b.c.d` is treated as IPv4. Malformed input never matches. */
export function cidrContains(list: string[], addr: string): boolean {
  const ip = parseIp(addr);
  if (!ip) return false;
  const max = ip.version === 4 ? 32n : 128n;
  return list.some((item) => {
    const net = parseNet(item);
    if (net?.version !== ip.version) return false;
    const shift = max - BigInt(net.bits);
    return net.value >> shift === ip.value >> shift;
  });
}
