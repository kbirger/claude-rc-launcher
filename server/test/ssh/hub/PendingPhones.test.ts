import { describe, expect, test } from "bun:test";
import { PendingPhones, PHONE_WAIT_MS } from "../../../src/ssh/hub/PendingPhones";
import { TargetError } from "../../../src/ssh/TargetStore";

const start = Date.parse("2026-12-15T10:00:00Z");

function phones() {
  const clock = { now: start };
  return { clock, phones: new PendingPhones(() => clock.now) };
}

function statusOf(work: () => unknown): number | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(TargetError);
    return (error as TargetError).status;
  }
}

describe("pending phones", () => {
  test("a phone keeps its own copy of the secret, and lists a 6 digit code but no secret", () => {
    const { phones: list } = phones();
    const given = new Uint8Array(32).fill(4);
    const code = list.add("s1", "Pixel", given);
    given.fill(0);

    expect(code).toMatch(/^\d{6}$/);
    expect(list.secretOf("s1")).toEqual(new Uint8Array(32).fill(4));
    expect(list.list()).toEqual([{ id: "s1", name: "Pixel", code, expiresAt: "2026-12-15T10:10:00.000Z" }]);
  });

  test("at most 3 phones wait, and an expired one makes room", () => {
    const { clock, phones: list } = phones();
    for (const id of ["s1", "s2", "s3"]) list.add(id, id, new Uint8Array(32));
    expect(
      statusOf(() => {
        list.needRoom();
      }),
    ).toBe(409);
    expect(statusOf(() => list.add("s4", "s4", new Uint8Array(32)))).toBe(409);

    clock.now = start + PHONE_WAIT_MS;
    expect(
      statusOf(() => {
        list.needRoom();
      }),
    ).toBeUndefined();
  });

  test("after 10 minutes the phone is gone and its secret is zeroed", () => {
    const { clock, phones: list } = phones();
    list.add("s1", "Pixel", new Uint8Array(32).fill(4));
    const kept = list.secretOf("s1");

    clock.now = start + PHONE_WAIT_MS - 1;
    expect(list.list()).toHaveLength(1);
    clock.now = start + PHONE_WAIT_MS;
    expect(list.list()).toEqual([]);
    expect(kept).toEqual(new Uint8Array(32));
    expect(statusOf(() => list.secretOf("s1"))).toBe(404);
  });

  test("remove zeroes the secret, and an unknown id is 404", () => {
    const { phones: list } = phones();
    list.add("s1", "Pixel", new Uint8Array(32).fill(4));
    const kept = list.secretOf("s1");
    list.remove("s1");
    expect(kept).toEqual(new Uint8Array(32));
    expect(statusOf(() => list.secretOf("s1"))).toBe(404);
    expect(statusOf(() => list.secretOf("nope"))).toBe(404);
  });
});
