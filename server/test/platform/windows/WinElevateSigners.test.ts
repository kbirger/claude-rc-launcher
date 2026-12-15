import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newPipeName } from "../../../src/platform/windows/pipe";
import { elevatePipeCall, WinElevateSigners } from "../../../src/platform/windows/WinElevateSigners";
import { rejectsWith } from "../../support";

function setup(answer: object | Error) {
  const sent: unknown[] = [];

  const call = (request: unknown) => {
    sent.push(request);

    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };

  return { sent, signers: new WinElevateSigners(call) };
}

const device = { kid: "k1", name: "Phone", approver: "alice", fingerprint: "SHA256:abc" };

describe("WinElevateSigners", () => {
  test("apply sends devices-apply and reads the result", async () => {
    const { sent, signers } = setup({ ok: true, result: "applied" });

    expect(await signers.apply("a.b.c")).toEqual({ result: "applied" });
    expect(sent).toEqual([{ op: "devices-apply", ticket: "a.b.c" }]);
    expect(await setup({ ok: true, result: "already" }).signers.apply("t")).toEqual({ result: "already" });
  });

  test("apply gives the error of the service", async () => {
    expect(await setup({ ok: false, error: "ticket expired" }).signers.apply("t")).toEqual({ error: "ticket expired" });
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

    expect(await signers.list()).toEqual({ node: "win", authentik: false, devices: [device] });
    expect(sent).toEqual([{ op: "devices-list" }]);
  });

  test("list gives undefined on a refusal, a pipe failure or a bad shape", async () => {
    expect(await setup({ ok: false, error: "no" }).signers.list()).toBeUndefined();
    expect(await setup(new Error("no pipe")).signers.list()).toBeUndefined();
    expect(await setup({ ok: true, signers: { authentik: "yes" } }).signers.list()).toBeUndefined();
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
