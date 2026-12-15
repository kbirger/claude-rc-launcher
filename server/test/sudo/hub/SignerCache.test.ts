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

describe("SignerCache kids", () => {
  test("keeps the ids of the reported devices, never their keys, and saves them", async () => {
    const { cache, saved } = rig({
      node: "aihub",
      authentik: true,
      devices: [{ kid: "d-1", name: "Pixel", approver: "ann", fingerprint: "ab", key: "secret" }, { name: "no id" }],
    });
    await cache.refreshHost("h1");

    expect(cache.signers().h1).toEqual({ authentik: true, devices: 2, kids: ["d-1"], node: "aihub", seenAt: 5 });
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
