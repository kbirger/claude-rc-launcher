import * as client from "openid-client";
import { describe, expect, test } from "bun:test";
import type { HostClient } from "../../../src/hosts";
import type { HubTopics } from "../../../src/hosts/hubTopics";
import type { PushMessage } from "../../../src/push";
import { MessageBus } from "../../../src/shared/MessageBus";
import { SudoService } from "../../../src/sudo/hub/SudoService";
import type { SudoExchange } from "../../../src/sudo/hub/SudoService";

const NOW = 1_800_000_000_000;
const REDIRECT = "https://rc.example.com/sudo/callback";
const SECRET_ARG = "very-secret-argument";

const nonceFor = (exp: unknown): string =>
  Buffer.from(JSON.stringify({ argv: [SECRET_ARG], exp, rand: "abc" })).toString("base64url");

const goodNonce = () => nonceFor(NOW / 1000 + 300);

interface Call {
  node: string;
  method: string;
  path: string;
  json: unknown;
}

function setup(
  options: {
    off?: boolean;
    status?: (path: string) => number;
    exchange?: SudoExchange;
    changeResult?: { ok: true } | { ok: false; error: string };
    accessLink?: string;
    deviceOnly?: (hostId: string) => boolean;
    acceptsDevices?: (hostId: string) => boolean;
  } = {},
) {
  let now = NOW;
  const approvedChanges: { id: string; ticket: string }[] = [];
  const endedChanges: { id: string; reason: string }[] = [];
  const calls: Call[] = [];
  const pushes: PushMessage[] = [];
  const audit: string[] = [];
  const timers: { fn: () => void; at: number; cleared: boolean }[] = [];
  const exchanges: { url: string; state: string; nonce: string | undefined; verifier: string | undefined }[] = [];
  const status = options.status ?? (() => 204);

  const clientFor = (node: string): HostClient => ({
    call: (method, path, callOptions) => {
      calls.push({ node, method, path, json: callOptions?.json });
      const code = status(path);
      return Promise.resolve({ status: code, body: code === 204 ? null : { error: "x" } });
    },
    stream: () => Promise.reject(new Error("no stream")),
  });

  const service = new SudoService({
    ...(options.off
      ? {}
      : {
          oidc: {
            redirectUri: REDIRECT,
            discover: () =>
              Promise.resolve(
                new client.Configuration(
                  {
                    issuer: "https://auth.example.com/o/sudo/",
                    authorization_endpoint: "https://auth.example.com/authorize",
                  },
                  "sudo-client",
                ),
              ),
            exchange:
              options.exchange ??
              ((_config, callbackUrl, checks) => {
                exchanges.push({
                  url: callbackUrl.href,
                  state: checks.expectedState,
                  nonce: checks.expectedNonce,
                  verifier: checks.pkceCodeVerifier,
                });
                return Promise.resolve({ id_token: "ID-TOKEN" });
              }),
          },
        }),
    ...(options.accessLink ? { accessLink: options.accessLink } : {}),
    ...(options.deviceOnly ? { deviceOnly: options.deviceOnly } : {}),
    ...(options.acceptsDevices ? { acceptsDevices: options.acceptsDevices } : {}),
    client: (hostId) => (hostId === "gone" ? undefined : clientFor(hostId)),
    names: () => Promise.resolve({ node: "nas", instance: "work" }),
    approveChange: (id, ticket) => {
      approvedChanges.push({ id, ticket });
      return Promise.resolve(options.changeResult ?? { ok: true });
    },
    onChangeEnded: (id, reason) => void endedChanges.push({ id, reason }),
    push: (message) => {
      pushes.push(message);
    },
    audit: (line) => audit.push(line),
    now: () => now,
    timers: {
      setTimeout: (fn, ms) => {
        const handle = { fn, at: now + ms, cleared: false };
        timers.push(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        (handle as { cleared: boolean }).cleared = true;
      },
    },
    newId: (() => {
      let counter = 0;
      return () => `id${++counter}`;
    })(),
  });

  const flush = async () => {
    // The PKCE challenge uses the real crypto API, which answers after a macrotask.
    for (let index = 0; index < 3; index++) await new Promise((resolve) => setImmediate(resolve));
  };

  const advance = async (ms: number) => {
    now += ms;

    for (const handle of timers) {
      if (handle.cleared || handle.at > now) continue;
      handle.cleared = true;
      handle.fn();
    }

    await flush();
  };

  const request = async (extra: Record<string, unknown> = {}, host = "n1", type = "sudo.request"): Promise<void> => {
    service.onNodeEvent(host, type, { requestId: "r1", instanceId: "i1", nonce: goodNonce(), ...extra });
    await flush();
  };

  const rejects = () => calls.filter((call) => call.path.endsWith("/reject"));

  return { service, calls, pushes, audit, advance, flush, request, rejects, exchanges, approvedChanges, endedChanges };
}

describe("SudoService request", () => {
  test("creates one entry, sends the link to the node and one push", async () => {
    const rig = setup();
    await rig.request({ reason: "install" });
    const [entry] = rig.service.list();
    expect(rig.service.list()).toHaveLength(1);
    expect(entry).toMatchObject({
      id: "id1",
      nodeId: "n1",
      requestId: "r1",
      instanceId: "i1",
      reason: "install",
      createdAt: NOW,
      expiresAt: NOW + 300_000,
    });
    const link = new URL(entry.link);
    expect(link.origin + link.pathname).toBe("https://auth.example.com/authorize");
    expect(link.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(link.searchParams.get("scope")).toBe("openid");
    expect(link.searchParams.get("state")).toBe("id1");
    expect(link.searchParams.get("nonce")).toBe(goodNonce());
    expect(link.searchParams.get("response_type")).toBe("code");
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");
    expect(link.searchParams.get("code_challenge")).toBeTruthy();
    expect(rig.calls).toEqual([
      { node: "n1", method: "POST", path: "/api/sudo/requests/r1/link", json: { url: entry.link } },
    ]);
    expect(rig.pushes).toHaveLength(1);
    expect(rig.pushes[0]).toMatchObject({
      title: "Sudo approval requested",
      body: "nas on work: install",
      url: "/sudo/open/id1",
      tag: "sudo-id1",
    });
  });

  test("the push and the list hold no argument text and no nonce", async () => {
    const rig = setup();
    await rig.request();
    const [entry] = rig.service.list();
    const pushText = JSON.stringify(rig.pushes[0]);
    expect(pushText).not.toContain(SECRET_ARG);
    expect(pushText).not.toContain(goodNonce());
    expect(rig.pushes[0]?.url).toBe("/sudo/open/id1");
    expect(rig.service.link("id1")).toBe(entry.link);
    expect(rig.service.link("nope")).toBeUndefined();
    // The link of the entry holds the request as the OIDC nonce, as it must. Nothing else of the entry does.
    const { link: _link, ...rest } = entry;
    expect(JSON.stringify(rest)).not.toContain(goodNonce());
    expect(Object.keys(entry).sort()).toEqual(
      ["createdAt", "expiresAt", "id", "instanceId", "link", "nodeId", "requestId"].sort(),
    );
  });

  test("writes one audit line for the new entry, with no nonce and no argument", async () => {
    const rig = setup();
    await rig.request();
    const lines = rig.audit.filter((line) => line.startsWith("audit sudo"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("id=id1");
    expect(lines[0]).toContain("node=n1");
    expect(lines[0]).toContain("instance=i1");
    expect(lines.join("")).not.toContain(SECRET_ARG);
    expect(lines.join("")).not.toContain(goodNonce());
  });

  test("sudo off: refuses at once and sends no push", async () => {
    const rig = setup({ off: true });
    await rig.request();
    expect(rig.rejects()).toEqual([
      {
        node: "n1",
        method: "POST",
        path: "/api/sudo/requests/r1/reject",
        json: { reason: "sudo approval is not set up on the hub" },
      },
    ]);
    expect(rig.pushes).toEqual([]);
    expect(rig.service.list()).toEqual([]);
  });

  test("refuses a nonce with a missing, wrong, past or too distant exp", async () => {
    const bad: unknown[] = [undefined, "soon", NOW / 1000 - 1, NOW / 1000, NOW / 1000 + 601];

    for (const exp of bad) {
      const rig = setup();
      await rig.request({ nonce: nonceFor(exp) });
      expect(rig.rejects().map((call) => call.json)).toEqual([{ reason: "the request is not valid" }]);
      expect(rig.pushes).toEqual([]);
      expect(rig.service.list()).toEqual([]);
    }
  });

  test("refuses a nonce that is not base64url JSON", async () => {
    const rig = setup();
    await rig.request({ nonce: "!!!not json" });
    expect(rig.rejects().map((call) => call.json)).toEqual([{ reason: "the request is not valid" }]);
  });

  test("a request that the node did not stamp with an id is dropped", async () => {
    const rig = setup();
    rig.service.onNodeEvent("n1", "sudo.request", { instanceId: "i1", nonce: goodNonce() });
    await rig.flush();
    expect(rig.calls).toEqual([]);
    expect(rig.service.list()).toEqual([]);
  });

  test("a 404 to the link means the requester is gone: no entry, no push", async () => {
    const rig = setup({ status: () => 404 });
    await rig.request();
    expect(rig.service.list()).toEqual([]);
    expect(rig.pushes).toEqual([]);
    expect(rig.rejects()).toEqual([]);
    expect(rig.audit.some((line) => line.includes("the requester is gone"))).toBe(true);
  });
});

describe("SudoService callback", () => {
  test("an unknown state is refused", async () => {
    const rig = setup();
    const result = await rig.service.callback(new URL(`${REDIRECT}?state=nope&code=c`));
    expect(result).toEqual({ ok: false, error: "unknown or finished request" });
    const none = await rig.service.callback(new URL(`${REDIRECT}?code=c`));
    expect(none).toEqual({ ok: false, error: "unknown or finished request" });
  });

  test("sends the ID token to the node, closes the push and removes the entry", async () => {
    const rig = setup();
    await rig.request();
    const result = await rig.service.callback(new URL(`${REDIRECT}?state=id1&code=c`));
    expect(result).toEqual({ ok: true });
    expect(rig.calls.at(-1)).toEqual({
      node: "n1",
      method: "POST",
      path: "/api/sudo/requests/r1/ticket",
      json: { token: "ID-TOKEN" },
    });
    expect(rig.exchanges).toHaveLength(1);
    expect(rig.exchanges[0]?.state).toBe("id1");
    expect(rig.exchanges[0]?.url).toBe(`${REDIRECT}?state=id1&code=c`);
    expect(rig.exchanges[0]?.nonce).toBe(goodNonce());
    expect(rig.exchanges[0]?.verifier).toBeTruthy();
    expect(rig.service.list()).toEqual([]);
    expect(rig.pushes.at(-1)).toMatchObject({ tag: "sudo-id1", close: true });
    expect(rig.rejects()).toEqual([]);
    expect(rig.audit.join("\n")).not.toContain("ID-TOKEN");
    const again = await rig.service.callback(new URL(`${REDIRECT}?state=id1&code=c`));
    expect(again).toEqual({ ok: false, error: "unknown or finished request" });
  });

  test("the exchange gets the configured redirect address, whatever origin the request came on", async () => {
    const rig = setup();
    await rig.request();
    const result = await rig.service.callback(new URL("http://127.0.0.1:8080/sudo/callback?state=id1&code=c"));
    expect(result).toEqual({ ok: true });
    const exchanged = new URL(rig.exchanges[0]?.url ?? "");
    expect(exchanged.origin + exchanged.pathname).toBe(REDIRECT);
    expect(exchanged.search).toBe("?state=id1&code=c");
  });

  test("a failed code exchange ends the request", async () => {
    const rig = setup({ exchange: () => Promise.reject(new Error("bad code")) });
    await rig.request();
    const result = await rig.service.callback(new URL(`${REDIRECT}?state=id1&code=c`));
    expect(result).toEqual({ ok: false, error: "the sign-in failed" });
    expect(rig.service.list()).toEqual([]);
    expect(rig.rejects().map((call) => call.json)).toEqual([{ reason: "the sign-in failed" }]);
  });

  test("a 404 to the ticket means the requester is gone", async () => {
    const rig = setup({ status: (path) => (path.endsWith("/ticket") ? 404 : 204) });
    await rig.request();
    const result = await rig.service.callback(new URL(`${REDIRECT}?state=id1&code=c`));
    expect(result).toEqual({ ok: false, error: "the requester is gone" });
    expect(rig.service.list()).toEqual([]);
    expect(rig.rejects()).toEqual([]);
    expect(rig.pushes.at(-1)).toMatchObject({ close: true });
  });
});

describe("SudoService ends", () => {
  const ended = (rig: ReturnType<typeof setup>, reason: string) => {
    expect(rig.service.list()).toEqual([]);
    expect(rig.rejects().map((call) => call.json)).toEqual([{ reason }]);
    expect(rig.pushes.at(-1)).toMatchObject({ tag: "sudo-id1", close: true });
    const lines = rig.audit.filter((line) => line.startsWith("audit sudo end"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("id=id1");
    expect(lines[0]).toContain("node=n1");
    expect(lines[0]).toContain("instance=i1");
    expect(lines[0]).toContain(reason);
    expect(rig.audit.join("\n")).not.toContain(goodNonce());
    expect(rig.audit.join("\n")).not.toContain(SECRET_ARG);
  };

  test("deny refuses with the owner refused", async () => {
    const rig = setup();
    await rig.request();
    expect(await rig.service.deny("id1", "kir")).toBe(true);
    ended(rig, "the owner refused");
    expect(rig.audit.join("\n")).toContain("by=kir");
    expect(await rig.service.deny("id1", "kir")).toBe(false);
  });

  test("deny loses to an approval that is already in the code exchange", async () => {
    let finish: (value: { id_token: string }) => void = () => {};

    const rig = setup({
      exchange: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    await rig.request();
    const approving = rig.service.callback(new URL(`${REDIRECT}?state=id1&code=c`));
    await rig.flush();
    expect(await rig.service.deny("id1", "kir")).toBe(false);
    finish({ id_token: "ID-TOKEN" });
    expect(await approving).toEqual({ ok: true });
    expect(rig.rejects()).toEqual([]);
    expect(rig.calls.at(-1)?.path).toBe("/api/sudo/requests/r1/ticket");
  });

  test("expiry rejects with the request expired", async () => {
    const rig = setup();
    await rig.request();
    await rig.advance(300_000);
    ended(rig, "the request expired");
  });

  test("a finished request does not expire later", async () => {
    const rig = setup();
    await rig.request();
    await rig.service.callback(new URL(`${REDIRECT}?state=id1&code=c`));
    const before = rig.calls.length;
    await rig.advance(400_000);
    expect(rig.calls.length).toBe(before);
  });

  test("sudo.instance-off ends the entries of that instance only", async () => {
    const rig = setup();
    await rig.request();
    await rig.request({ requestId: "r2", instanceId: "i2" });
    rig.service.onNodeEvent("n1", "sudo.instance-off", { instanceId: "i1" });
    await rig.flush();
    expect(rig.service.list().map((entry) => entry.requestId)).toEqual(["r2"]);
    expect(rig.rejects().map((call) => call.json)).toEqual([{ reason: "the instance stopped sudo requests" }]);
  });

  test("sudo.cancel ends that entry without a reject, closes the push and writes one audit line", async () => {
    const rig = setup();
    await rig.request();
    await rig.request({ requestId: "r2" });
    rig.service.onNodeEvent("n2", "sudo.cancel", { requestId: "r1" });
    rig.service.onNodeEvent("n1", "sudo.cancel", { requestId: "r1" });
    await rig.flush();
    expect(rig.service.list().map((entry) => entry.requestId)).toEqual(["r2"]);
    expect(rig.rejects()).toEqual([]);
    expect(rig.pushes.at(-1)).toMatchObject({ tag: "sudo-id1", close: true });
    const lines = rig.audit.filter((line) => line.startsWith("audit sudo end"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("id=id1");
    expect(lines[0]).toContain("the requester is gone");
    rig.service.onNodeEvent("n1", "sudo.cancel", { requestId: "r1" });
    rig.service.onNodeEvent("n1", "sudo.cancel", { nothing: true });
    await rig.flush();
    expect(rig.audit.filter((line) => line.startsWith("audit sudo end"))).toHaveLength(1);
  });

  test("onNodeOffline ends the entries of that node only", async () => {
    const rig = setup();
    await rig.request();
    await rig.request({ requestId: "r2" }, "n2");
    rig.service.onNodeOffline("n1");
    await rig.flush();
    expect(rig.service.list().map((entry) => entry.nodeId)).toEqual(["n2"]);
    expect(rig.rejects().map((call) => call.json)).toEqual([{ reason: "the node went offline" }]);
  });

  test("stop rejects every entry with the hub restarted", async () => {
    const rig = setup();
    await rig.request();
    await rig.request({ requestId: "r2" }, "n2");
    rig.service.stop();
    await rig.flush();
    expect(rig.service.list()).toEqual([]);
    expect(rig.rejects().map((call) => call.json)).toEqual([
      { reason: "the hub restarted" },
      { reason: "the hub restarted" },
    ]);
    expect(rig.pushes.filter((message) => message.close === true)).toHaveLength(2);
  });

  test("a failed reject call is logged and does not throw", async () => {
    const rig = setup({ status: (path) => (path.endsWith("/reject") ? 500 : 204) });
    await rig.request();
    expect(await rig.service.deny("id1", "kir")).toBe(true);
    expect(rig.audit.some((line) => line.includes("reject failed"))).toBe(true);
  });

  test("an unknown node is ended too", async () => {
    const rig = setup();
    await rig.request({}, "gone");
    expect(rig.service.list()).toEqual([]);
    expect(rig.pushes).toEqual([]);
  });
});

describe("SudoService.listen", () => {
  test("node.sudo.request makes an entry, and host.removed ends the entries of that node", async () => {
    const rig = setup();
    const bus = new MessageBus<HubTopics>();
    const off = rig.service.listen(bus);

    bus.publish("node.sudo.request", { host: "n1", value: { requestId: "r1", instanceId: "i1", nonce: goodNonce() } });
    await rig.flush();
    expect(rig.service.list().map((entry) => entry.nodeId)).toEqual(["n1"]);
    bus.publish("host.removed", { host: "n1" });
    await rig.flush();

    expect(rig.service.list()).toEqual([]);
    off();
  });

  test("host.offline ends the entries of that node", async () => {
    const rig = setup();
    const bus = new MessageBus<HubTopics>();
    rig.service.listen(bus);
    await rig.request();

    bus.publish("host.offline", { host: "n1" });
    await rig.flush();

    expect(rig.service.list()).toEqual([]);
  });
});

describe("SudoService device changes", () => {
  const CHANGE_NONCE = "eyJ2IjozfQ";
  const CHANGE_EXP = NOW / 1000 + 86_400;

  async function withChange(options: Parameters<typeof setup>[0] = {}) {
    const rig = setup(options);
    rig.service.addChange({ id: "c1", nonce: CHANGE_NONCE, exp: CHANGE_EXP });
    await rig.flush();
    return rig;
  }

  test("a change gets an authentik link with its nonce, and no node call and no push", async () => {
    const rig = await withChange();
    const link = new URL(rig.service.link("c1") ?? "");

    expect(link.searchParams.get("state")).toBe("c1");
    expect(link.searchParams.get("nonce")).toBe(CHANGE_NONCE);
    expect(rig.calls).toEqual([]);
    expect(rig.pushes).toEqual([]);
    expect(rig.service.list()).toEqual([]);
  });

  test("the callback gives the ID token to the change service, not to a node", async () => {
    const rig = await withChange();
    const result = await rig.service.callback(new URL(`${REDIRECT}?state=c1&code=c`));

    expect(result).toEqual({ ok: true });
    expect(rig.exchanges[0]?.nonce).toBe(CHANGE_NONCE);
    expect(rig.approvedChanges).toEqual([{ id: "c1", ticket: "ID-TOKEN" }]);
    expect(rig.calls).toEqual([]);
    expect(rig.service.link("c1")).toBeUndefined();
    expect(rig.endedChanges).toEqual([]);
    expect(rig.audit.at(-1)).toContain("reason=approved");
  });

  test("a refusal of the change service is the answer of the callback", async () => {
    const rig = await withChange({ changeResult: { ok: false, error: "unknown or finished change" } });

    expect(await rig.service.callback(new URL(`${REDIRECT}?state=c1&code=c`))).toEqual({
      ok: false,
      error: "unknown or finished change",
    });
    expect(rig.calls).toEqual([]);
  });

  test("a failed sign-in ends the change in the change service, with no call to a node", async () => {
    const rig = await withChange({ exchange: () => Promise.reject(new Error("bad code")) });

    expect(await rig.service.callback(new URL(`${REDIRECT}?state=c1&code=c`))).toEqual({
      ok: false,
      error: "the sign-in failed",
    });
    expect(rig.endedChanges).toEqual([{ id: "c1", reason: "the sign-in failed" }]);
    expect(rig.approvedChanges).toEqual([]);
    expect(rig.calls).toEqual([]);
  });

  test("a change entry lives until the end of the change, not for the 10 minutes of a request", async () => {
    const rig = await withChange();
    await rig.advance(3_600_000);
    expect(rig.service.link("c1")).toBeDefined();

    await rig.advance(86_400_000);
    expect(rig.service.link("c1")).toBeUndefined();
    expect(rig.endedChanges).toEqual([{ id: "c1", reason: "the change expired" }]);
    expect(rig.calls).toEqual([]);
  });

  test("a node going offline or away does not end a change, and endChange does with its reason", async () => {
    const rig = await withChange();
    rig.service.onNodeOffline("");
    rig.service.onNodeOffline("n1");
    expect(rig.service.link("c1")).toBeDefined();

    rig.service.endChange("c1", "the owner refused");
    expect(rig.service.link("c1")).toBeUndefined();
    expect(rig.audit.at(-1)).toContain('reason="the owner refused"');
    expect(rig.endedChanges).toEqual([]);
  });

  test("stop ends a change entry without a call to a node, and the change stays pending", async () => {
    const rig = await withChange();
    rig.service.stop();
    await rig.flush();

    expect(rig.service.link("c1")).toBeUndefined();
    expect(rig.calls).toEqual([]);
    expect(rig.endedChanges).toEqual([]);
  });

  test("without authentik a change gets no entry", async () => {
    const rig = await withChange({ off: true });

    expect(rig.service.link("c1")).toBeUndefined();
  });

  test("an id that a request already has is not taken", async () => {
    const rig = setup();
    await rig.request();
    rig.service.addChange({ id: "id1", nonce: CHANGE_NONCE, exp: CHANGE_EXP });
    await rig.flush();

    expect(new URL(rig.service.link("id1") ?? "").searchParams.get("nonce")).toBe(goodNonce());
  });
});

const ACCESS = "https://rc.example.com/access";
/** A hub without authentik whose nodes take device tickets. */
const DEVICE_HUB = { off: true, accessLink: ACCESS, acceptsDevices: () => true };

/** A ticket in the form of a signed token whose payload names a request. The hub checks no signature. */
const deviceTicket = (nonce: unknown, signature = "c2ln"): string =>
  `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify({ nonce, sub: "phone" })).toString("base64url")}.${signature}`;

describe("SudoService without authentik", () => {
  test("accepts a request, gives the node the Access requests link and pushes to that page", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request({ reason: "install" });

    expect(rig.rejects()).toEqual([]);
    expect(rig.calls).toEqual([
      { node: "n1", method: "POST", path: "/api/sudo/requests/r1/link", json: { url: ACCESS } },
    ]);
    expect(rig.service.list()).toHaveLength(1);
    expect(rig.service.list()[0]).toMatchObject({ id: "id1", nodeId: "n1", requestId: "r1", link: ACCESS });
    expect(rig.pushes).toHaveLength(1);
    expect(rig.pushes[0]).toMatchObject({ title: "Sudo approval requested", url: "/access", tag: "sudo-id1" });
  });

  test("refuses at once a request of a node that takes no device ticket", async () => {
    const rig = setup({ ...DEVICE_HUB, acceptsDevices: (hostId) => hostId !== "n1" });
    await rig.request();

    expect(rig.rejects().map((call) => call.json)).toEqual([
      { reason: "node n1 accepts no device tickets and the hub has no authentik" },
    ]);
    expect(rig.calls).toHaveLength(1);
    expect(rig.service.list()).toEqual([]);
    expect(rig.pushes).toEqual([]);
  });

  test("without the signer facts a request is refused too", async () => {
    const rig = setup({ off: true, accessLink: ACCESS });
    await rig.request();
    expect(rig.rejects().map((call) => call.json)).toEqual([
      { reason: "node n1 accepts no device tickets and the hub has no authentik" },
    ]);
  });

  test("with authentik the device facts do not matter", async () => {
    const rig = setup({ acceptsDevices: () => false });
    await rig.request();
    expect(rig.rejects()).toEqual([]);
    expect(rig.service.list()).toHaveLength(1);
  });

  test("still refuses a request that is not valid", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request({ nonce: nonceFor(NOW / 1000 + 601) });
    expect(rig.rejects().map((call) => call.json)).toEqual([{ reason: "the request is not valid" }]);
  });

  test("open answers that authentik is not set up", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request();
    expect(rig.service.open("id1")).toEqual({ status: 409, error: "authentik is not set up" });
  });

  test("a callback finds nothing", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request();
    const result = await rig.service.callback(new URL(`${REDIRECT}?state=id1&code=c`));
    expect(result).toEqual({ ok: false, error: "unknown or finished request" });
    expect(rig.service.list()).toHaveLength(1);
  });
});

describe("SudoService open", () => {
  test("gives the authentik link of a ready request, and 404 for an unknown one", async () => {
    const rig = setup();
    await rig.request();
    const link = rig.service.link("id1");
    expect(link).toBeTruthy();
    expect(rig.service.open("id1")).toEqual({ link: link ?? "" });
    expect(rig.service.open("nope")).toEqual({
      status: 404,
      error: "This sudo request has ended or is not ready yet.",
    });
  });
});

describe("SudoService requests", () => {
  test("marks the requests of a node that takes only device tickets", async () => {
    const rig = setup({ deviceOnly: (hostId) => hostId === "pi" });
    await rig.request();
    rig.service.onNodeEvent("pi", "sudo.request", { requestId: "r2", instanceId: "i2", nonce: goodNonce() });
    await rig.flush();

    expect(rig.service.requests().map((entry) => [entry.nodeId, entry.deviceOnly])).toEqual([
      ["n1", false],
      ["pi", true],
    ]);
  });

  test("each request carries its nonce, which a device signs, with and without authentik", async () => {
    for (const options of [{}, DEVICE_HUB]) {
      const rig = setup(options);
      await rig.request();
      expect(rig.service.requests().map((entry) => entry.nonce)).toEqual([goodNonce()]);
    }
  });

  test("without the signer facts no request is device-only", async () => {
    const rig = setup();
    await rig.request();
    expect(rig.service.requests().map((entry) => entry.deviceOnly)).toEqual([false]);
  });
});

describe("SudoService device ticket", () => {
  const tickets = (rig: ReturnType<typeof setup>) => rig.calls.filter((call) => call.path.endsWith("/ticket"));

  test("forwards the ticket to the node like an authentik ticket and ends the request", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request();
    const ticket = deviceTicket(goodNonce());

    expect(await rig.service.deviceTicket("id1", ticket)).toEqual({ ok: true });
    expect(tickets(rig)).toEqual([
      { node: "n1", method: "POST", path: "/api/sudo/requests/r1/ticket", json: { token: ticket } },
    ]);
    expect(rig.service.list()).toEqual([]);
    expect(rig.rejects()).toEqual([]);
    expect(rig.pushes.at(-1)).toMatchObject({ tag: "sudo-id1", close: true });
    expect(rig.audit.join("\n")).not.toContain(ticket);
  });

  test("a request whose link is not ready yet takes no ticket", async () => {
    const rig = setup({ ...DEVICE_HUB });
    rig.service.onNodeEvent("n1", "sudo.request", { requestId: "r1", instanceId: "i1", nonce: goodNonce() });

    expect(await rig.service.deviceTicket("id1", deviceTicket(goodNonce()))).toEqual({
      ok: false,
      error: "unknown or finished request",
    });
    await rig.flush();
    expect(tickets(rig)).toEqual([]);
    expect(await rig.service.deviceTicket("id1", deviceTicket(goodNonce()))).toEqual({ ok: true });
  });

  test("works on a hub with authentik too", async () => {
    const rig = setup();
    await rig.request();
    expect(await rig.service.deviceTicket("id1", deviceTicket(goodNonce()))).toEqual({ ok: true });
    expect(tickets(rig)).toHaveLength(1);
  });

  test("the first valid ticket wins: two at once forward exactly once", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request();
    const results = await Promise.all([
      rig.service.deviceTicket("id1", deviceTicket(goodNonce(), "b25l")),
      rig.service.deviceTicket("id1", deviceTicket(goodNonce(), "dHdv")),
    ]);

    expect(results).toEqual([{ ok: true }, { ok: false, error: "unknown or finished request" }]);
    expect(tickets(rig)).toHaveLength(1);
  });

  test("a ticket for another request is refused, forwards nothing and keeps the request", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request();

    for (const ticket of [
      deviceTicket(nonceFor(NOW / 1000 + 200)),
      deviceTicket(undefined),
      `eyJhbGciOiJFUzI1NiJ9.${Buffer.from("not json").toString("base64url")}.c2ln`,
    ])
      expect(await rig.service.deviceTicket("id1", ticket)).toEqual({
        ok: false,
        error: "the ticket is not for this request",
      });

    expect(tickets(rig)).toEqual([]);
    expect(rig.service.list()).toHaveLength(1);
    // The request still takes the right ticket.
    expect(await rig.service.deviceTicket("id1", deviceTicket(goodNonce()))).toEqual({ ok: true });
  });

  test("a ticket that is not a signed token is refused", async () => {
    const rig = setup({ ...DEVICE_HUB });
    await rig.request();

    for (const ticket of ["", "a.b", "a.b.c.d", "a.b!.c", `a.${"b".repeat(16_384)}.c`])
      expect(await rig.service.deviceTicket("id1", ticket)).toEqual({
        ok: false,
        error: "the ticket is not a signed token",
      });

    expect(tickets(rig)).toEqual([]);
  });

  test("an unknown request, a finished one and a device change are not pending", async () => {
    const rig = setup();
    await rig.request();
    await rig.service.deny("id1", "ann");
    rig.service.addChange({ id: "c1", nonce: goodNonce(), exp: NOW / 1000 + 300 });
    await rig.flush();
    const ticket = deviceTicket(goodNonce());

    for (const id of ["nope", "id1", "c1"])
      expect(await rig.service.deviceTicket(id, ticket)).toEqual({ ok: false, error: "unknown or finished request" });

    expect(tickets(rig)).toEqual([]);
  });

  test("a request whose requester is gone answers so", async () => {
    const rig = setup({ ...DEVICE_HUB, status: (path) => (path.endsWith("/ticket") ? 404 : 204) });
    await rig.request();
    expect(await rig.service.deviceTicket("id1", deviceTicket(goodNonce()))).toEqual({
      ok: false,
      error: "the requester is gone",
    });
    expect(rig.service.list()).toEqual([]);
  });

  test("a node that does not take the ticket ends the request with a reject", async () => {
    const rig = setup({ ...DEVICE_HUB, status: (path) => (path.endsWith("/ticket") ? 400 : 204) });
    await rig.request();
    expect(await rig.service.deviceTicket("id1", deviceTicket(goodNonce()))).toEqual({
      ok: false,
      error: "the node did not take the ticket",
    });
    expect(rig.rejects().map((call) => call.json)).toEqual([{ reason: "the node did not take the ticket" }]);
  });
});
