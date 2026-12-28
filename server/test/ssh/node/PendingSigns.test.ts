import { beforeEach, describe, expect, test } from "bun:test";
import type { NodeEvent } from "../../../src/hosts/NodeStreamState";
import { GrantEndedError, PendingSigns } from "../../../src/ssh/node/PendingSigns";
import { newNodeBus, onNodeEvent } from "../../nodebus";
import { rejection } from "../../support";

const KEY = Uint8Array.of(1);
const DATA = Uint8Array.of(2, 3);

let seen: Extract<NodeEvent, { type: "ssh.sign" }>[];
let signs: PendingSigns;

beforeEach(() => {
  const events = newNodeBus();
  seen = [];
  onNodeEvent(events, (event) => {
    if (event.type === "ssh.sign") seen.push(event);
  });
  signs = new PendingSigns(events, 1000);
});

describe("PendingSigns", () => {
  test("a binding goes into the event in base64", async () => {
    const binding = { hostKey: Uint8Array.of(4), sessionId: Uint8Array.of(5), signature: Uint8Array.of(6) };
    const signing = signs.forwarder("g1", binding)(KEY, DATA, 0);
    const [{ signId }] = seen;

    expect(seen).toEqual([
      {
        type: "ssh.sign",
        signId,
        grantId: "g1",
        keyBlob: "AQ==",
        data: "AgM=",
        flags: 0,
        binding: { hostKey: "BA==", sessionId: "BQ==", signature: "Bg==" },
      },
    ]);
    signs.resolve(signId, KEY);
    expect(await signing).toEqual(KEY);
  });

  test("the event of a grant agent has no binding field", async () => {
    const signing = signs.forwarder("g1")(KEY, DATA, 0);
    expect(seen[0]).not.toHaveProperty("binding");
    signs.resolve(seen[0].signId, KEY);
    await signing;
  });

  test("a refusal says that the grant ended only with the code of the hub", async () => {
    const ended = rejection(signs.forwarder("g1")(KEY, DATA, 0));
    const refused = rejection(signs.forwarder("g1")(KEY, DATA, 0));
    signs.reject(seen[0].signId, "grant is ended", "grant-ended");
    signs.reject(seen[1].signId, "the login is for another account");

    expect(await ended).toBeInstanceOf(GrantEndedError);
    expect((await ended).message).toBe("grant is ended");
    expect(await refused).not.toBeInstanceOf(GrantEndedError);
  });

  test("the end of one grant is a GrantEndedError, and a reset is not: a login must not ask again then", async () => {
    const ended = rejection(signs.forwarder("g1")(KEY, DATA, 0));
    const reset = rejection(signs.forwarder("g2")(KEY, DATA, 0));
    signs.fail("g1", "the grant ended");
    expect(await ended).toBeInstanceOf(GrantEndedError);
    expect(signs.has(seen[1].signId)).toBe(true);
    signs.fail(undefined, "the node was reset");
    expect(await reset).not.toBeInstanceOf(GrantEndedError);
  });
});
