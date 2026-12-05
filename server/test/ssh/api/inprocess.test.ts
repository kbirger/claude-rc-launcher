// The in-process paths of a hub: a router that is called with `request`, with no parent app.
import { expect, test } from "bun:test";
import { onError } from "../../../src/fallbacks";
import { localHostClient } from "../../../src/ssh/api/local";
import { sudoLocalRouter } from "../../../src/sudo/api/local";
import type { SudoNodeOptions } from "../../../src/sudo/node/types";

test("the sudo routes of the host `local` find their broker through the in-process client", async () => {
  const waiting: string[] = [];
  const broker = {
    isWaiting: (id: string) => (waiting.push(id), false),
  } as Partial<SudoNodeOptions["broker"]> as SudoNodeOptions["broker"];
  const client = localHostClient(
    sudoLocalRouter({ broker, events: {} as Partial<SudoNodeOptions["events"]> as SudoNodeOptions["events"] }, onError),
  );
  const reply = await client.call("POST", "/api/sudo/requests/abc/reject", { json: { reason: "no" } });

  expect(reply.status).toBe(404);
  expect(waiting).toEqual(["abc"]);
});
