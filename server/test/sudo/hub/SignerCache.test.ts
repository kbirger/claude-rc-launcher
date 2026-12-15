import { describe, expect, test } from "bun:test";
import type { HostClient } from "../../../src/hosts";
import { SignerCache } from "../../../src/sudo/hub/SignerCache";
import type { SignerSummary } from "../../../src/sudo/hub/SignerCache";

function rig(body: unknown) {
  const saved: Record<string, SignerSummary>[] = [];
  const client = { call: () => Promise.resolve({ status: 200, body }) } as unknown as HostClient;
  const cache = new SignerCache({
    client: () => client,
    save: (summaries) => {
      saved.push(summaries);

      return Promise.resolve();
    },
    now: () => 5,
  });

  return { cache, saved };
}

describe("SignerCache answers", () => {
  function sequence(replies: ({ status: number; body: unknown } | Error)[]) {
    const client = {
      call: () => {
        const reply = replies.shift();

        return reply instanceof Error || !reply ? Promise.reject(reply ?? new Error("none")) : Promise.resolve(reply);
      },
    } as unknown as HostClient;

    return new SignerCache({ client: () => client, save: () => Promise.resolve(), now: () => 5 });
  }

  const listed = { status: 200, body: { node: "pi", authentik: false, devices: [{ kid: "d-1" }] } };

  test("a 503 (the helper cannot answer now) and a lost connection keep the last summary", async () => {
    const cache = sequence([listed, { status: 503, body: { error: "locked" } }, new Error("unreachable")]);
    await cache.refreshHost("pi");
    await cache.refreshHost("pi");
    await cache.refreshHost("pi");

    expect(cache.signers().pi).toMatchObject({ node: "pi", kids: ["d-1"] });
    expect(cache.sudoHosts()).toEqual([{ hostId: "pi", node: "pi" }]);
  });

  test("only a 404 (no sudo on the node) drops the host from the sudo hosts", async () => {
    const cache = sequence([listed, { status: 404, body: { error: "no sudo" } }]);
    await cache.refreshHost("pi");
    await cache.refreshHost("pi");

    expect(cache.signers().pi).toBeNull();
    expect(cache.sudoHosts()).toEqual([]);
  });
});

describe("SignerCache kids", () => {
  test("keeps the ids of the reported devices, never their keys, and saves them", async () => {
    const { cache, saved } = rig({
      node: "aihub",
      authentik: true,
      devices: [{ kid: "d-1", name: "Pixel", approver: "ann", fingerprint: "ab", key: "secret" }, { name: "no id" }],
    });
    await cache.refreshHost("h1");

    expect(cache.signers().h1).toEqual({
      authentik: true,
      devices: 2,
      kids: ["d-1"],
      // The name, approver and fingerprint of a device with all four fields: the Sudo devices page shows them.
      reported: [{ kid: "d-1", name: "Pixel", approver: "ann", fingerprint: "ab" }],
      node: "aihub",
      seenAt: 5,
    });
    expect(JSON.stringify(saved)).not.toContain("secret");
    expect(saved.at(-1)?.h1.kids).toEqual(["d-1"]);
  });

  test("an entry that an older hub stored loads without kids, which means unknown", async () => {
    const { cache } = rig({});
    await cache.restore({ h1: { authentik: true, devices: 1, node: "aihub", seenAt: 1 } }, ["h1"]);

    expect(cache.signers().h1).toEqual({ authentik: true, devices: 1, node: "aihub", seenAt: 1 });
    expect(cache.signers().h1).not.toHaveProperty("kids");
  });

  test("an entry with kids keeps them over a restart", async () => {
    const { cache } = rig({});
    await cache.restore({ h1: { authentik: true, devices: 1, kids: ["d-1"], node: "aihub", seenAt: 1 } }, ["h1"]);

    expect(cache.signers().h1?.kids).toEqual(["d-1"]);
  });
});
