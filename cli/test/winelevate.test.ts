import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { ExitError } from "../src/creds";
import { runElevatedWindows } from "../src/winelevate";

const folder = mkdtempSync(path.join(os.tmpdir(), "winelevate-"));
const servers: Server[] = [];
afterAll(() => {
  servers.forEach((server) => server.close());
  rmSync(folder, { recursive: true, force: true });
});

const HANDLES = { stdout: 0x1f4, stderr: 0x2a8 };
let serial = 0;

/**
 * A fake elevate service: it keeps the first line that a client sends, then writes `answer` (when given) and closes.
 */
function fakeService(answer: string | undefined) {
  serial += 1;
  const pipe = path.join(folder, `pipe-${serial}`);
  const lines: string[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      lines.push(buffer.slice(0, end));
      if (answer === undefined) socket.end();
      else socket.end(answer);
    });
  });
  server.listen(pipe);
  servers.push(server);
  return { pipe, lines };
}

const run = (pipe: string) => runElevatedWindows("tok.en.sig", { pipe, stdHandles: () => Promise.resolve(HANDLES) });

async function failure(pipe: string): Promise<ExitError> {
  try {
    await run(pipe);
  } catch (error) {
    if (error instanceof ExitError) return error;
    throw error;
  }

  throw new Error("no error");
}

describe("runElevatedWindows", () => {
  test("sends the ticket and the two handle values, and returns the exit code", async () => {
    const service = fakeService(`${JSON.stringify({ ok: true, exit: 3 })}\n`);
    expect(await run(service.pipe)).toBe(3);
    expect(service.lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { ticket: "tok.en.sig", stdout: 0x1f4, stderr: 0x2a8 },
    ]);
  });

  test("an error answer becomes an ExitError with its text and code 1", async () => {
    const service = fakeService(`${JSON.stringify({ ok: false, error: "ticket: already used" })}\n`);
    const error = await failure(service.pipe);
    expect(error.message).toBe("ticket: already used");
    expect(error.code).toBe(1);
  });

  test("a close without an answer is an error", async () => {
    const service = fakeService(undefined);
    expect((await failure(service.pipe)).message).toBe("the elevate service closed the connection without an answer");
  });

  test("an answer that is not the protocol is an error", async () => {
    const service = fakeService(`${JSON.stringify({ ok: true, exit: "3" })}\n`);
    expect((await failure(service.pipe)).message).toBe("the elevate service sent a bad answer");
  });

  test("a service that is not there gives the not set up text", async () => {
    const error = await failure(path.join(folder, "missing"));
    expect(error.message).toStartWith("sudo requests are not set up on this node: cannot reach the elevate service");
  });

  test("a missing stdout handle is refused before the service is asked", async () => {
    const service = fakeService(`${JSON.stringify({ ok: true, exit: 0 })}\n`);
    const result = runElevatedWindows("t", {
      pipe: service.pipe,
      stdHandles: () => Promise.resolve({ stdout: 0, stderr: HANDLES.stderr }),
    });
    expect(result).rejects.toThrow("this process has no stdout or stderr handle");
    await result.catch(() => undefined);
    expect(service.lines).toEqual([]);
  });
});
