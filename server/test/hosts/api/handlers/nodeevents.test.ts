import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import { nodeEventsRoute } from "../../../../src/hosts/api/handlers/nodeevents";
import { trackStreams } from "../../../../src/shared/sse";
import { newNodeBus } from "../../../nodebus";
import { defined } from "../../../support";

describe("nodeEventsRoute", () => {
  test("a throw while the snapshot is built still ends the hub stream once", async () => {
    const counts = { started: 0, ended: 0 };

    const events = {
      bus: newNodeBus(),
      snapshot: () => {
        throw new Error("boom");
      },
      lines: () => [],
    };

    const hubStream = () => {
      counts.started++;

      return () => {
        counts.ended++;
      };
    };

    const app = new Hono();
    trackStreams(app);
    app.get("/events", nodeEventsRoute({ events, hubStream }));
    const reader = defined((await app.request("/events")).body).getReader();
    while (!(await reader.read()).done);
    expect(counts).toEqual({ started: 1, ended: 1 });
  });
});
