import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { deviceId, fingerprint, publicKeyOf } from "../../../src/sudo/hub/change";
import type { DeviceKey } from "../../../src/sudo/hub/change";
import { ChangeTicketCheck } from "../../../src/sudo/hub/ChangeTicketCheck";
import type { SignerSummary } from "../../../src/sudo/hub/SignerCache";
import type { EnrolledDevice } from "../../../src/sudo/hub/SudoDeviceStore";

function makeKey() {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKey = publicKeyOf(pair.publicKey.export({ format: "jwk" }) as unknown as DeviceKey);

  return { privateKey: pair.privateKey, publicKey, kid: deviceId(publicKey) };
}

type Key = ReturnType<typeof makeKey>;

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A device ticket as a phone makes it. `claims` and `kid` override the right values. */
function ticketOf(
  key: Key,
  claims: Record<string, unknown> = {},
  kid = key.kid,
  headerMembers: Record<string, unknown> = {},
): string {
  const header = encode({ alg: "ES256", kid, ...headerMembers });
  const body = encode({ iss: "claude-rc-device", aud: "claude-rc-elevate", sub: "alice", nonce: "n", ...claims });
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363",
  });

  return `${header}.${body}.${signature.toString("base64url")}`;
}

function enrolled(key: Key): EnrolledDevice {
  return {
    kid: key.kid,
    name: "Pixel",
    approver: "alice",
    key: key.publicKey,
    fingerprint: fingerprint(key.publicKey),
    addedAt: 1,
  };
}

const summary = (kids?: string[]): SignerSummary => ({
  authentik: false,
  devices: kids?.length ?? 0,
  ...(kids ? { kids } : {}),
  node: "pi",
  seenAt: 1,
});

function checkOf(devices: EnrolledDevice[], summaries: Record<string, SignerSummary | null>) {
  return new ChangeTicketCheck({
    device: (kid) => devices.find((device) => device.kid === kid),
    summary: (hostId) => summaries[hostId],
  });
}

const change = { hosts: { local: "aihub", pi: "pi" } };

describe("ChangeTicketCheck", () => {
  test("a kid that no node reports and no device has is refused", () => {
    const key = makeKey();
    const check = checkOf([], { local: summary([]), pi: summary(["d-0000000000000000"]) });

    expect(check.error(change, ticketOf(key))).toBe(`no node trusts the key ${key.kid}`);
  });

  test("a ticket with no kid is refused", () => {
    const key = makeKey();
    const header = encode({ alg: "ES256" });
    const ticket = `${header}.${encode({ nonce: "n" })}.c2ln`;

    expect(checkOf([enrolled(key)], {}).error(change, ticket)).toBe("the ticket names no key");
  });

  test("an enrolled device with a valid ticket is accepted", () => {
    const key = makeKey();

    expect(checkOf([enrolled(key)], {}).error(change, ticketOf(key))).toBeUndefined();
  });

  test("an enrolled device with a signature of another key is refused", () => {
    const key = makeKey();
    const other = makeKey();
    const forged = ticketOf(other, {}, key.kid);

    expect(checkOf([enrolled(key)], {}).error(change, forged)).toBe(
      `the ticket signature does not match device ${key.kid}`,
    );
  });

  test("an enrolled device with a wrong sub, iss or aud is refused", () => {
    const key = makeKey();
    const check = checkOf([enrolled(key)], {});

    expect(check.error(change, ticketOf(key, { sub: "mallory" }))).toBe(
      `the ticket is not for the approver of device ${key.kid}`,
    );
    expect(check.error(change, ticketOf(key, { iss: "authentik" }))).toBe(
      `the ticket is not for the approver of device ${key.kid}`,
    );
    expect(check.error(change, ticketOf(key, { aud: "x" }))).toBe(
      `the ticket is not for the approver of device ${key.kid}`,
    );
  });

  test("a header that is not exactly ES256 without crit is refused, enrolled or not, even with a valid signature", () => {
    const key = makeKey();
    const check = checkOf([enrolled(key)], { local: summary([key.kid]) });
    const strange = checkOf([], { local: summary([key.kid]) });

    // A `crit` member of any value is refused, also an empty list: the node refuses every header with `crit`.
    for (const headerMembers of [
      { alg: "none" },
      { alg: "HS256" },
      { alg: "es256" },
      { crit: ["exp"] },
      { crit: [] },
    ]) {
      const ticket = ticketOf(key, {}, key.kid, headerMembers);

      expect(check.error(change, ticket)).toBe("the ticket is not signed with ES256 (and no crit)");
      expect(strange.error(change, ticket)).toBe("the ticket is not signed with ES256 (and no crit)");
    }
  });

  test("aud may be the audience or a list of exactly it, like the node takes it", () => {
    const key = makeKey();
    const check = checkOf([enrolled(key)], {});

    expect(check.error(change, ticketOf(key, { aud: ["claude-rc-elevate"] }))).toBeUndefined();
    expect(check.error(change, ticketOf(key, { aud: ["claude-rc-elevate", "x"] }))).toBe(
      `the ticket is not for the approver of device ${key.kid}`,
    );
  });

  test("a kid that only a node reports is accepted: the hub holds no key to check", () => {
    const key = makeKey();
    const check = checkOf([], { local: summary([]), pi: summary([key.kid]) });

    expect(check.error(change, ticketOf(key))).toBeUndefined();
  });

  test("a target whose summary has no kids list cannot be judged: accepted", () => {
    const key = makeKey();

    expect(checkOf([], { local: summary([]), pi: summary() }).error(change, ticketOf(key))).toBeUndefined();
  });

  test("a target with no summary at all cannot be judged either; a target with no sudo does not count", () => {
    const key = makeKey();

    expect(checkOf([], { local: summary([]) }).error(change, ticketOf(key))).toBeUndefined();
    expect(checkOf([], { local: summary([]), pi: null }).error(change, ticketOf(key))).toBe(
      `no node trusts the key ${key.kid}`,
    );
  });
});
