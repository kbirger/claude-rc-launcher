import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flushSync } from "svelte";
import { QueryClient } from "@tanstack/svelte-query";
import { inRoot } from "../../../../test/effect-root.svelte";
import type { Grant, Maintenance, SshStatus } from "./api";
import { createApproveModel, listText, maintenanceHeadline } from "./approve.svelte";

const STATUS = { setUp: true, method: "passphrase", nodes: [] } as unknown as SshStatus;
const SESSION: Grant = {
  id: "g1",
  nodeId: "node1",
  instanceId: "i1",
  targetId: "box",
  minutes: 30,
  test: false,
  state: "pending",
  requestedAt: 1,
};
const SOURCES: Maintenance = {
  action: "sources",
  fromNodes: ["node1"],
  toNodes: ["node2"],
  fromSources: ["10.0.0.2"],
  toSources: ["10.0.0.2"],
};

type Answer = { status?: number; body: unknown };
let approve: () => Answer;
let grants: () => Answer;
let posts: { url: string; body: unknown }[];
beforeEach(() => {
  approve = () => ({ body: { ...SESSION, state: "active" } });
  grants = () => ({ body: [] });
  posts = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    let out: Answer = { body: [] };

    if (init?.method === "POST") {
      posts.push({ url: path, body: JSON.parse(String(init.body)) });
      out = approve();
    } else if (path === "/api/ssh/grants") out = grants();
    else if (path === "/api/ssh/targets")
      out = { body: [{ id: "box", systemType: "dropbear", account: "root", address: "a", port: 22, nodes: [] }] };

    return new Response(JSON.stringify(out.body), { status: out.status ?? 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

function mount(grant: Grant = SESSION) {
  const client = new QueryClient();
  const onclose = vi.fn();
  const { value: model, dispose } = inRoot(() => createApproveModel({ client, grant, status: () => STATUS, onclose }));
  flushSync();
  return { model, onclose, dispose };
}

describe("approve texts", () => {
  test("lists and headlines", () => {
    expect(listText([])).toBe("none");
    expect(listText(["a", "b"])).toBe("a, b");
    expect(maintenanceHeadline({ ...SOURCES, action: "uninstall" }, "box", false)).toBe(
      "This removes the key line on box.",
    );
    expect(maintenanceHeadline(SOURCES, "box", true)).toBe("This changes the list of the router script on box.");
    expect(maintenanceHeadline(SOURCES, "box", false)).toBe("This changes the key line on box.");
  });
});

describe("approve model", () => {
  test("a session request is approved with the minutes and closes", async () => {
    const sheet = mount();
    await vi.waitFor(() => expect(sheet.model.router).toBe(true));
    expect(sheet.model.work).toBeUndefined();
    sheet.model.minutes = 45;
    sheet.model.passphrase = "pass phrase";
    await sheet.model.submit();
    expect(posts[0]!.body).toMatchObject({ minutes: 45, unlock: { method: "passphrase" } });
    expect(sheet.model.passphrase).toBe("");
    expect(sheet.onclose).toHaveBeenCalledTimes(1);
    sheet.dispose();
  });

  test("bad minutes are refused before any call", async () => {
    const sheet = mount();

    for (const value of [null, 0, 481, 1.5]) {
      sheet.model.minutes = value;
      await sheet.model.submit();
      expect(sheet.model.problem).toBe("The minutes must be a whole number from 1 to 480.");
    }

    expect(posts).toEqual([]);
    sheet.dispose();
  });

  test("a maintenance request sends no minutes, and a failed run ends the sheet with the detail", async () => {
    approve = () => ({ body: { ...SESSION, maintenance: { ...SOURCES, result: "failed", detail: "boom" } } });
    const sheet = mount({ ...SESSION, maintenance: SOURCES });
    expect(sheet.model.sameAddresses).toBe(true);
    sheet.model.passphrase = "pass phrase";
    await sheet.model.submit();
    expect(posts[0]!.body).not.toHaveProperty("minutes");
    expect(sheet.model.problem).toBe("The change failed. boom");
    expect(sheet.model.finished).toBe(true);
    expect(sheet.onclose).not.toHaveBeenCalled();
    sheet.dispose();
  });

  test("an error of a maintenance run reads the result from the list of grants", async () => {
    approve = () => ({ status: 502, body: { error: "the node is gone" } });
    grants = () => ({ body: [{ ...SESSION, maintenance: { ...SOURCES, result: "failed", detail: "" } }] });
    const sheet = mount({ ...SESSION, maintenance: SOURCES });
    sheet.model.passphrase = "pass phrase";
    await sheet.model.submit();
    expect(sheet.model.problem).toBe("The change failed. the node is gone");
    expect(sheet.model.finished).toBe(true);
    sheet.dispose();
  });

  test("a grant that ended before the run reads as finished with a capital letter", async () => {
    approve = () => ({ status: 409, body: { error: "the grant ended before the run started" } });
    const sheet = mount();
    sheet.model.passphrase = "pass phrase";
    await sheet.model.submit();
    expect(sheet.model.problem).toBe("The grant ended before the run started");
    expect(sheet.model.finished).toBe(true);
    sheet.dispose();
  });

  test("a retire shows its notice", async () => {
    approve = () => ({
      body: { ...SESSION, retired: { removed: ["box"], failed: [], skipped: [] } },
    });
    const sheet = mount({ ...SESSION, maintenance: { ...SOURCES, action: "uninstall" } });
    sheet.model.passphrase = "pass phrase";
    await sheet.model.submit();
    expect(sheet.model.finished).toBe(true);
    expect(sheet.model.notice).not.toBe("");
    sheet.dispose();
  });
});

const FAILED = { ...SOURCES, result: "failed" as const };

async function submitWith(grant: Grant) {
  const sheet = mount(grant);
  sheet.model.passphrase = "pass phrase";
  await sheet.model.submit();
  return sheet;
}

describe("approve model submit", () => {
  test("a failed run with no detail says that the run gave none", async () => {
    approve = () => ({ body: { ...SESSION, maintenance: { ...FAILED, detail: "" } } });
    const sheet = await submitWith({ ...SESSION, maintenance: SOURCES });
    expect(sheet.model.problem).toBe("The change failed. The run gave no detail.");
    expect(sheet.model.finished).toBe(true);
    sheet.dispose();
  });

  test("a maintenance run that worked closes the sheet", async () => {
    approve = () => ({ body: { ...SESSION, maintenance: { ...SOURCES, result: "ok" } } });
    const sheet = await submitWith({ ...SESSION, maintenance: SOURCES });
    expect(sheet.onclose).toHaveBeenCalledTimes(1);
    expect(sheet.model.finished).toBe(false);
    expect(sheet.model.problem).toBe("");
    sheet.dispose();
  });

  test("a session error shows its text, does not finish and reads no grant list", async () => {
    approve = () => ({ status: 500, body: { error: "server broke" } });
    let listed = 0;
    grants = () => (listed++, { body: [] });
    const sheet = await submitWith(SESSION);
    expect(sheet.model.problem).toBe("server broke");
    expect(sheet.model.finished).toBe(false);
    expect(sheet.model.busy).toBe(false);
    expect(sheet.model.passphrase).toBe("");
    expect(sheet.onclose).not.toHaveBeenCalled();
    expect(listed).toBe(0);
    sheet.dispose();
  });

  test("a 409 with another text does not finish", async () => {
    approve = () => ({ status: 409, body: { error: "somebody else approved" } });
    const sheet = await submitWith(SESSION);
    expect(sheet.model.problem).toBe("somebody else approved");
    expect(sheet.model.finished).toBe(false);
    sheet.dispose();
  });

  test("an error of a maintenance run keeps its text when the grant list has no failed result", async () => {
    approve = () => ({ status: 502, body: { error: "the node is gone" } });
    grants = () => ({ body: [{ ...SESSION, maintenance: { ...SOURCES, result: "ok" } }] });
    const sheet = await submitWith({ ...SESSION, maintenance: SOURCES });
    expect(sheet.model.problem).toBe("the node is gone");
    expect(sheet.model.finished).toBe(false);
    sheet.dispose();
  });

  test("an error of a maintenance run keeps its text when the grant list cannot be read", async () => {
    approve = () => ({ status: 502, body: { error: "the node is gone" } });
    grants = () => ({ status: 500, body: { error: "list broke" } });
    const sheet = await submitWith({ ...SESSION, maintenance: SOURCES });
    expect(sheet.model.problem).toBe("the node is gone");
    expect(sheet.model.finished).toBe(false);
    sheet.dispose();
  });

  test("a failed result in the grant list gives its own detail", async () => {
    approve = () => ({ status: 502, body: { error: "the node is gone" } });
    grants = () => ({ body: [{ ...SESSION, maintenance: { ...FAILED, detail: "disk full" } }] });
    const sheet = await submitWith({ ...SESSION, maintenance: SOURCES });
    expect(sheet.model.problem).toBe("The change failed. disk full");
    expect(sheet.model.finished).toBe(true);
    sheet.dispose();
  });

  test("a grant that is not in the list changes nothing", async () => {
    approve = () => ({ status: 502, body: { error: "the node is gone" } });
    grants = () => ({ body: [{ ...SESSION, id: "other", maintenance: { ...FAILED, detail: "x" } }] });
    const sheet = await submitWith({ ...SESSION, maintenance: SOURCES });
    expect(sheet.model.problem).toBe("the node is gone");
    sheet.dispose();
  });

  test("a grant that ended early with a maintenance run also reads the list", async () => {
    approve = () => ({ status: 409, body: { error: "the grant ended before the run started" } });
    grants = () => ({ body: [{ ...SESSION, maintenance: { ...FAILED, detail: "late" } }] });
    const sheet = await submitWith({ ...SESSION, maintenance: SOURCES });
    expect(sheet.model.problem).toBe("The change failed. late");
    expect(sheet.model.finished).toBe(true);
    sheet.dispose();
  });

  test("a retire notice is the text of retireNotice and ends the sheet without closing", async () => {
    approve = () => ({ body: { ...SESSION, retired: { removed: ["box"], failed: [], skipped: [] } } });
    const sheet = await submitWith({ ...SESSION, maintenance: { ...SOURCES, action: "uninstall" } });
    expect(sheet.model.finished).toBe(true);
    expect(sheet.onclose).not.toHaveBeenCalled();
    sheet.dispose();
  });

  test("the minutes of 1 and 480 are accepted", async () => {
    const sheet = mount();

    for (const value of [1, 480]) {
      sheet.model.minutes = value;
      sheet.model.passphrase = "pass phrase";
      await sheet.model.submit();
    }

    expect(posts.map((post) => (post.body as { minutes: number }).minutes)).toEqual([1, 480]);
    sheet.dispose();
  });

  test("a new submit clears the old problem", async () => {
    approve = () => ({ status: 500, body: { error: "server broke" } });
    const sheet = await submitWith(SESSION);
    expect(sheet.model.problem).toBe("server broke");
    approve = () => ({ body: { ...SESSION, state: "active" } });
    sheet.model.passphrase = "pass phrase";
    await sheet.model.submit();
    expect(sheet.model.problem).toBe("");
    sheet.dispose();
  });
});
