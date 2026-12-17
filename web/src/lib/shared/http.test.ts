import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, hostUrl, request } from "./http";
import { useFetchStub } from "../../../test/fetch-stub";
import { fakeBridge } from "../../../test/fakebridge";

const { calls, stub } = useFetchStub();

test("409 rejects with ApiError carrying status and body", async () => {
  stub(409, { error: "already running", instance: { id: "x" } });
  const err = (await request("POST", `${hostUrl("local")}/instances`, { path: "/p" }).catch(
    (error: unknown) => error,
  )) as ApiError;
  expect(err).toBeInstanceOf(ApiError);
  expect(err.status).toBe(409);
  expect(err.message).toBe("already running");
  expect(err.body.instance).toEqual({ id: "x" });
});

test("401 reloads the app root, which starts login in oidc mode and lets the proxy log in in proxy-jwt mode", async () => {
  stub(401, { error: "unauthorized" });
  await request("GET", `${hostUrl("local")}/instances`).catch(() => {});
  expect(Reflect.get(globalThis, "location").href).toBe("/");
});

test("a 204 reply resolves with undefined", async () => {
  stub(204, null);
  expect(await request("DELETE", `${hostUrl("local")}/instances/abc`)).toBeUndefined();
  expect(calls[0]!.init?.method).toBe("DELETE");
});

test("a 502 body's error becomes the ApiError message", async () => {
  stub(502, { error: "host nas: unreachable", host: "nas" });
  const err = (await request("GET", `${hostUrl("nas")}/instances`).catch((error: unknown) => error)) as ApiError;
  expect(err).toBeInstanceOf(ApiError);
  expect(err.status).toBe(502);
  expect(err.message).toBe("host nas: unreachable");
});

test("428 yields an ApiError with body.code untrusted", async () => {
  stub(428, { error: "not trusted", code: "untrusted", user: "alice", path: "/p" });
  const err = (await request("POST", `${hostUrl("local")}/instances`, { path: "/p" }).catch(
    (error: unknown) => error,
  )) as ApiError;
  expect(err).toBeInstanceOf(ApiError);
  expect(err.status).toBe(428);
  expect(err.body.code).toBe("untrusted");
});

test("hostUrl encodes the host id", () => {
  expect(hostUrl("a/b")).toBe("/api/hosts/a%2Fb");
});

describe("inside the app shell", () => {
  let remove: () => void = () => {};

  afterEach(() => remove());

  test("a 401 asks the app for a fresh session and runs the call once more", async () => {
    const bridge = fakeBridge();
    remove = bridge.install();
    let answers = 0;
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ ok: true }), { status: answers++ === 0 ? 401 : 200 }),
    );
    expect(await request("GET", "/api/me")).toEqual({ ok: true });
    expect(bridge.sent.map((message) => message.type)).toEqual(["webSession"]);
  });

  test("a second 401 does not loop and does not start a browser login", async () => {
    const bridge = fakeBridge();
    remove = bridge.install();
    vi.stubGlobal("location", { href: "/sessions" });
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 401 }));
    await expect(request("GET", "/api/me")).rejects.toBeInstanceOf(ApiError);
    expect(bridge.sent).toHaveLength(1);
    expect(Reflect.get(globalThis, "location").href).toBe("/sessions");
  });

  test("a failed renewal gives the 401", async () => {
    remove = fakeBridge({ webSession: { ok: false, error: "log in again" } }).install();
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 401 }));
    const error = (await request("GET", "/api/me").catch((caught: unknown) => caught)) as ApiError;
    expect(error.status).toBe(401);
  });
});
