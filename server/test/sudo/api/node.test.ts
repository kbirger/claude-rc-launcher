import type { MiddlewareHandler } from "hono";
import { describe, expect, test } from "bun:test";
import { onError } from "../../../src/app";
import type { Config } from "../../../src/config/parse";
import { NodeStreamState } from "../../../src/hosts/NodeStreamState";
import type { NodeEvent } from "../../../src/hosts/NodeStreamState";
import type { Instances } from "../../../src/instances/types";
import { sudoLocalRouter } from "../../../src/sudo/api/local";
import { SudoBroker } from "../../../src/sudo/node/SudoBroker";
import { newNodeBus, onNodeEvent } from "../../nodebus";
import { rejectsWith } from "../../support";
import { testNodeApp } from "../../wiring";

const cfg = { mode: "node", name: "pi", roots: ["/srv"] } as unknown as Config;
const instances = { list: () => Promise.resolve([]) } as unknown as Instances;

const auth: MiddlewareHandler = async (context, next) => {
  if (context.req.header("authorization") !== "Bearer ok") return context.json({ error: "unauthorized" }, 401);
  await next();
  return undefined;
};

const headers = { authorization: "Bearer ok", "content-type": "application/json" };

function setup() {
  const events = newNodeBus();
  const seen: NodeEvent[] = [];
  onNodeEvent(events, (event) => seen.push(event));
  const broker = new SudoBroker({ events });
  const app = testNodeApp({
    cfg,
    instances,
    auth,
    events: new NodeStreamState(events),
    sudo: { events, broker },
    sshUsable: () => Promise.resolve(true),
  });
  const post = (path: string, body: unknown, withAuth = true) =>
    app.request(`/api/sudo${path}`, {
      method: "POST",
      headers: withAuth ? headers : { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const requestId = (): string => {
    const event = seen.find((item) => item.type === "sudo.request");
    if (event?.type !== "sudo.request") throw new Error("no sudo.request event");
    return event.requestId;
  };

  const stream = () => app.request("/api/events", { headers: { authorization: "Bearer ok" } });

  return { broker, post, requestId, stream };
}

/** Reads the stream until the first event (the snapshot) has come. */
async function firstEvent(response: Response): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  if (!response.body) throw new Error("no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";

  while (!text.includes("\n\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }

  return reader;
}

describe("sudo node routes", () => {
  test("link, then ticket resolve the request", async () => {
    const { broker, post, requestId } = setup();
    const links: string[] = [];
    const result = broker.request({ instanceId: "i1", nonce: "n" }, (url) => links.push(url));
    const id = requestId();
    expect((await post(`/requests/${id}/link`, { url: "https://auth.example/a?b=1" })).status).toBe(204);
    expect(links).toEqual(["https://auth.example/a?b=1"]);
    expect((await post(`/requests/${id}/ticket`, { token: "jwt" })).status).toBe(204);
    expect(await result).toEqual({ token: "jwt" });
  });

  test("reject rejects the request with the reason", async () => {
    const { broker, post, requestId } = setup();
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    expect((await post(`/requests/${requestId()}/reject`, { reason: "denied by the owner" })).status).toBe(204);
    await rejectsWith(result, "denied by the owner");
  });

  test("an unknown request id gives 404 on each route", async () => {
    const { post } = setup();
    expect((await post("/requests/nope/link", { url: "https://x.example/" })).status).toBe(404);
    expect((await post("/requests/nope/ticket", { token: "t" })).status).toBe(404);
    expect((await post("/requests/nope/reject", { reason: "r" })).status).toBe(404);
  });

  test("a bad body gives 400 and the request keeps waiting", async () => {
    const { broker, post, requestId } = setup();
    void broker.request({ instanceId: "i1", nonce: "n" }, () => {}).catch(() => {});
    const id = requestId();
    expect((await post(`/requests/${id}/link`, { url: 5 })).status).toBe(400);
    expect((await post(`/requests/${id}/link`, { url: "https://x.example/\nforged" })).status).toBe(400);
    expect((await post(`/requests/${id}/ticket`, { token: "" })).status).toBe(400);
    expect((await post(`/requests/${id}/reject`, {})).status).toBe(400);
    expect(broker.isWaiting(id)).toBe(true);
  });

  test("when the event stream of the hub closes, a waiting request ends with the hub connection was lost", async () => {
    const { broker, stream } = setup();
    const reader = await firstEvent(await stream());
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    await reader.cancel();
    await rejectsWith(result, "the hub connection was lost");
  });

  test("the routes need the node authentication", async () => {
    const { post } = setup();
    expect((await post("/requests/x/ticket", { token: "t" }, false)).status).toBe(401);
  });

  test("a node without sudo has no sudo routes", async () => {
    const app = testNodeApp({ cfg, instances, auth, sshUsable: () => Promise.resolve(true) });
    const response = await app.request("/api/sudo/requests/x/ticket", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: "t" }),
    });
    expect(response.status).toBe(404);
  });
});

describe("sudoLocalRouter", () => {
  test("serves the same routes under /api/sudo without authentication", async () => {
    const events = newNodeBus();
    const broker = new SudoBroker({ events });
    const router = sudoLocalRouter({ events, broker }, onError);
    const seen: NodeEvent[] = [];
    onNodeEvent(events, (event) => seen.push(event));
    const result = broker.request({ instanceId: "i1", nonce: "n" }, () => {});
    const event = seen[0];
    if (event.type !== "sudo.request") throw new Error("event");
    const response = await router.request(`/api/sudo/requests/${event.requestId}/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "t" }),
    });
    expect(response.status).toBe(204);
    expect(await result).toEqual({ token: "t" });
    expect(
      (
        await router.request("/api/sudo/requests/nope/ticket", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: "t" }),
        })
      ).status,
    ).toBe(404);
  });
});
