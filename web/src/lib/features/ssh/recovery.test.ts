import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flushSync } from "svelte";
import { QueryClient } from "@tanstack/svelte-query";
import { inRoot } from "../../../../test/effect-root.svelte";
import { createRecoveryModel } from "./recovery.svelte";

const prf = vi.hoisted(() => ({ registerPasskey: vi.fn(), unlockWithPasskey: vi.fn() }));
vi.mock("./prf", async (importActual) => ({ ...(await importActual<typeof import("./prf")>()), ...prf }));

const CODE = "ABCD-EFGH-IJKL-MNOP";
const PASS = "correct horse battery";
const SALT = "c2FsdA";
type Answer = { status?: number; body: unknown };
let calls: { method: string; url: string; body: unknown }[];
let answers: Record<string, () => Answer>;
beforeEach(() => {
  prf.registerPasskey.mockReset();
  prf.unlockWithPasskey.mockReset();
  calls = [];
  answers = {
    "POST /api/ssh/unlock/slots/begin": () => ({ body: { id: "s1", salt: SALT } }),
    "POST /api/ssh/recovery/begin": () => ({ body: { slot: { id: "s1", type: "passphrase", name: "Passphrase" } } }),
  };
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(url);
    calls.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const out = answers[`${method} ${path}`]?.() ?? { body: {} };
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

function mount() {
  const client = new QueryClient();
  const onclose = vi.fn();
  const { value: model, dispose } = inRoot(() => createRecoveryModel({ client, onclose }));
  flushSync();
  return { model, onclose, dispose };
}

const begins = () => calls.filter((call) => call.url === "/api/ssh/recovery/begin");

describe("recovery model", () => {
  test("the first step checks the code and the two passphrases before any call", async () => {
    const flow = mount();
    await flow.model.start();
    expect(flow.model.problem).toBe("Type the recovery code.");
    flow.model.code = CODE;
    flow.model.choice = "passphrase";
    await flow.model.start();
    expect(flow.model.problem).toBe("Type the new passphrase.");
    flow.model.passphrase = "short";
    await flow.model.start();
    expect(flow.model.problem).toMatch(/characters/);
    flow.model.passphrase = PASS;
    flow.model.again = "other";
    await flow.model.start();
    expect(flow.model.problem).toBe("The two passphrases do not match.");
    expect(calls).toEqual([]);
    flow.dispose();
  });

  test("a passphrase recovery sends the code with the new slot, completes and wipes the secrets", async () => {
    const flow = mount();
    flow.model.code = ` ${CODE} `;
    flow.model.choice = "passphrase";
    flow.model.passphrase = PASS;
    flow.model.again = PASS;
    await flow.model.start();
    expect(begins().map((call) => call.body)).toEqual([
      { code: CODE, id: "s1", secret: Buffer.from(PASS).toString("base64url") },
    ]);
    expect(flow.model.complete).toBe(true);
    expect([flow.model.code, flow.model.passphrase, flow.model.again]).toEqual(["", "", ""]);
    flow.dispose();
  });

  test("a 403 on begin reads as a wrong code, and a retry asks the same passkey for a new slot", async () => {
    prf.registerPasskey.mockResolvedValue({ credentialId: "c1", prf: true, proved: true, secret: "c2VjcmV0" });
    prf.unlockWithPasskey.mockResolvedValue("c2VjcmV0");
    answers["POST /api/ssh/recovery/begin"] = () => ({ status: 403, body: { error: "wrong recovery code" } });
    const flow = mount();
    flow.model.code = CODE;
    await flow.model.start();
    expect(flow.model.problem).toBe("The recovery code does not belong to this hub.");
    expect(flow.model.complete).toBe(false);
    answers["POST /api/ssh/recovery/begin"] = () => ({ body: {} });
    await flow.model.start();
    expect(prf.registerPasskey).toHaveBeenCalledTimes(1);
    expect(prf.unlockWithPasskey).toHaveBeenCalledWith("c1", SALT);
    expect(begins().at(-1)?.body).toEqual({ code: CODE, id: "s1", secret: "c2VjcmV0", credentialId: "c1" });
    expect(flow.model.complete).toBe(true);
    flow.dispose();
  });

  test("an unproven passkey waits for the test, and usePassphrase drops it", async () => {
    prf.registerPasskey.mockResolvedValue({ credentialId: "c2", prf: true, proved: false });
    const flow = mount();
    flow.model.code = CODE;
    await flow.model.start();
    expect(flow.model.untested).toBe("c2");
    expect(begins()).toEqual([]);
    flow.model.usePassphrase();
    expect(flow.model.untested).toBe("");
    expect(flow.model.choice).toBe("passphrase");
    flow.dispose();
  });

  test("a tested passkey is sent with the secret for the salt of its slot", async () => {
    prf.registerPasskey.mockResolvedValue({ credentialId: "c2", prf: true, proved: false });
    prf.unlockWithPasskey.mockResolvedValue("c2VjcmV0");
    const flow = mount();
    flow.model.code = CODE;
    await flow.model.start();
    await flow.model.testPasskey();
    expect(prf.unlockWithPasskey).toHaveBeenCalledWith("c2", SALT);
    expect(begins().map((call) => call.body)).toEqual([
      { code: CODE, id: "s1", secret: "c2VjcmV0", credentialId: "c2" },
    ]);
    expect(flow.model.complete).toBe(true);
    flow.dispose();
  });

  test("close wipes the code and the passphrases", () => {
    const flow = mount();
    flow.model.code = CODE;
    flow.model.passphrase = PASS;
    flow.model.again = PASS;
    flow.model.close();
    expect([flow.model.code, flow.model.passphrase, flow.model.again]).toEqual(["", "", ""]);
    expect(flow.onclose).toHaveBeenCalledTimes(1);
    flow.dispose();
  });
});
