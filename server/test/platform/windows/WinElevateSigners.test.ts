import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newPipeName } from "../../../src/platform/windows/pipe";
import { elevatePipeCall, filePresent, WinElevateSigners } from "../../../src/platform/windows/WinElevateSigners";
import { rejectsWith } from "../../support";

function setup(answer: object | Error, configPresent = true) {
  const sent: unknown[] = [];

  const call = (request: unknown) => {
    sent.push(request);

    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };

  return { sent, signers: new WinElevateSigners(call, () => configPresent) };
}

const device = { kid: "k1", name: "Phone", approver: "alice", fingerprint: "SHA256:abc" };

describe("WinElevateSigners", () => {
  test("apply sends devices-apply and reads the result", async () => {
    const { sent, signers } = setup({ ok: true, result: "applied" });

    expect(await signers.apply("a.b.c")).toEqual({ result: "applied" });
    expect(sent).toEqual([{ op: "devices-apply", ticket: "a.b.c" }]);
    expect(await setup({ ok: true, result: "already" }).signers.apply("t")).toEqual({ result: "already" });
  });

  test("apply gives the error of the service, which the hub tries again", async () => {
    expect(await setup({ ok: false, error: "elevate.json is locked" }).signers.apply("t")).toEqual({
      error: "elevate.json is locked",
    });
  });

  test("apply marks a final refusal of the service", async () => {
    expect(await setup({ ok: false, error: "ticket: expired", refused: true }).signers.apply("t")).toEqual({
      error: "ticket: expired",
      refused: true,
    });
  });

  test("apply refuses an unknown answer and gives a pipe failure as an error", async () => {
    expect(await setup({ ok: true, result: "x" }).signers.apply("t")).toEqual({
      error: "the elevate service gave an unknown answer",
    });
    expect(await setup(new Error("no pipe")).signers.apply("t")).toEqual({ error: "no pipe" });
  });

  test("list sends devices-list and drops the issuer", async () => {
    const { sent, signers } = setup({
      ok: true,
      signers: { node: "win", authentik: false, issuer: "x", devices: [device] },
    });

    expect(await signers.list()).toEqual({
      kind: "signers",
      list: { node: "win", authentik: false, devices: [device] },
    });
    expect(sent).toEqual([{ op: "devices-list" }]);
  });

  test("list gives none, and asks nothing, when elevate.json is not there", async () => {
    const { sent, signers } = setup({ ok: true, signers: { node: "win", authentik: true, devices: [] } }, false);

    expect((await signers.list()).kind).toBe("none");
    expect(sent).toEqual([]);
  });

  test("list gives none for a service from before the device signers", async () => {
    // An older service reads the line as a run request and refuses the unknown key.
    const old = { ok: false, error: 'message: json: unknown field "op"' };

    expect((await setup(old).signers.list()).kind).toBe("none");
    expect((await setup({ ok: true, signers: { authentik: true, devices: [] } }).signers.list()).kind).toBe("none");
  });

  test("list gives unavailable when the service cannot answer now", async () => {
    // The service is stopped or restarts: the pipe is missing while elevate.json is there.
    expect(await setup(new Error("connect ENOENT")).signers.list()).toEqual({
      kind: "unavailable",
      reason: "connect ENOENT",
    });
    expect(await setup({ ok: false, error: "elevate.json is locked by another process" }).signers.list()).toEqual({
      kind: "unavailable",
      reason: "elevate.json is locked by another process",
    });
    expect((await setup({ ok: true, signers: "x" }).signers.list()).kind).toBe("none");
  });
});

describe("filePresent", () => {
  test("is false only for a file that is surely missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "present-"));

    try {
      writeFileSync(join(dir, "elevate.json"), "{}");
      expect(filePresent(join(dir, "elevate.json"))).toBe(true);
      expect(filePresent(join(dir, "missing.json"))).toBe(false);
      expect(filePresent(join(dir, "elevate.json", "below"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("elevatePipeCall", () => {
  let folder: string | undefined;
  let server: Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    if (folder) rmSync(folder, { recursive: true, force: true });
    folder = undefined;
  });

  // The client only needs a path that node:net can connect to: a named pipe on Windows, a unix socket elsewhere.
  async function listen(reply: (line: string) => string | undefined): Promise<string> {
    folder = mkdtempSync(join(tmpdir(), "pipe-"));
    const path = process.platform === "win32" ? newPipeName("elevate-test") : join(folder, "sock");
    server = createServer((socket) => {
      socket.on("data", (chunk) => {
        const answer = reply(chunk.toString());
        if (answer !== undefined) socket.end(answer);
      });
    });
    await new Promise<void>((resolve) => server?.listen(path, resolve));

    return path;
  }

  test("sends one JSON line and reads one JSON line", async () => {
    const path = await listen((line) => `${JSON.stringify({ ok: true, echo: JSON.parse(line) as unknown })}\n`);

    expect(await elevatePipeCall(path)({ op: "devices-list" })).toEqual({ ok: true, echo: { op: "devices-list" } });
  });

  test("rejects when the pipe is missing, closes without an answer or answers garbage", async () => {
    const missing = process.platform === "win32" ? newPipeName("elevate-test") : join(tmpdir(), "no-such-pipe-here");
    await rejectsWith(elevatePipeCall(missing)({ op: "x" }));
    const silent = await listen(() => "");
    await rejectsWith(elevatePipeCall(silent)({ op: "x" }), "no answer");
  });

  test("rejects an answer that is not JSON", async () => {
    const path = await listen(() => "nope\n");

    await rejectsWith(elevatePipeCall(path)({ op: "x" }), "not JSON");
  });
});
