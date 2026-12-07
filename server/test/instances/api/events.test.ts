import { Hono } from "hono";
import { Subject, defer, finalize } from "rxjs";
import { expect, test } from "bun:test";
import { instancesEvents } from "../../../src/instances/api/handlers/events";
import type { InstanceStoreChange } from "../../../src/instances/InstancesStore";

test("the stream sends a snapshot, then a host event, and releases the viewer at close", async () => {
  const changes = new Subject<InstanceStoreChange>();

  const emit = (change: InstanceStoreChange) => {
    changes.next(change);
  };

  const viewers = { open: 0 };
  const app = new Hono();
  app.get(
    "/",
    instancesEvents({
      store: { answer: () => ({ hosts: [] }), changes },
      watched: (source) =>
        defer(() => {
          viewers.open++;
          return source;
        }).pipe(
          finalize(() => {
            viewers.open--;
          }),
        ),
    }),
  );
  const res = await app.request("/");
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  expect(await read()).toContain('event: snapshot\ndata: {"hosts":[]}');
  expect(viewers.open).toBe(1);
  emit({ type: "host", part: { host: { id: "pi", name: "Pi", status: "loading" }, instances: [] } });
  expect(await read()).toContain("event: host");
  await reader.cancel();
  await Bun.sleep(10);
  expect(viewers.open).toBe(0);
});
