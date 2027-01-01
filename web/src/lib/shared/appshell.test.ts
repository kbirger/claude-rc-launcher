import { afterEach, expect, test, vi } from "vitest";
import { AppShell, appShell, appStepId, appStepReturn, BRIDGE_NAME } from "./appshell";
import { fakeBridge } from "../../../test/fakebridge";

afterEach(() => {
  Reflect.deleteProperty(globalThis, BRIDGE_NAME);
  vi.useRealTimers();
});

test("with no bridge object the page is a plain browser page", () => {
  expect(appShell()).toBeUndefined();
});

test("an object without postMessage is no bridge", () => {
  Reflect.set(globalThis, BRIDGE_NAME, { hello: true });
  expect(appShell()).toBeUndefined();
});

test("the same bridge object gives the same client", () => {
  fakeBridge().install();
  expect(appShell()).toBeDefined();
  expect(appShell()).toBe(appShell());
});

test("approve sends the kind and the request id, and answers the app's result", async () => {
  const bridge = fakeBridge({ approve: { ok: true, value: "done" } });
  const shell = new AppShell(bridge.port);
  expect(await shell.approve("ssh", "g1")).toBe("done");
  expect(bridge.sent[0]).toMatchObject({ type: "approve", kind: "ssh", requestId: "g1" });
});

test("an unknown result counts as failed", async () => {
  const shell = new AppShell(fakeBridge({ approve: { ok: true, value: "signature" } }).port);
  expect(await shell.approve("ssh", "g1")).toBe("failed");
});

test("an error answer rejects with the app's text", async () => {
  const shell = new AppShell(fakeBridge({ phone: { ok: false, error: "no key" } }).port);
  await expect(shell.phone()).rejects.toThrow("no key");
});

test("a call that gets no answer ends at its time limit", async () => {
  vi.useFakeTimers();
  const shell = new AppShell(fakeBridge({ hello: "silent" }).port);
  const hello = shell.hello();
  vi.advanceTimersByTime(5_001);
  await expect(hello).rejects.toThrow('did not answer "hello"');
});

test("an answer for another id or a non-JSON message is ignored", async () => {
  const bridge = fakeBridge({ push: "silent" });
  const shell = new AppShell(bridge.port);
  const listeners: ((event: { data: unknown }) => void)[] = [];
  bridge.port.addEventListener = (_type, listener) => listeners.push(listener);
  const other = new AppShell(bridge.port);
  const pushed = other.push(true);
  listeners.forEach((listener) => listener({ data: "not json" }));
  listeners.forEach((listener) => listener({ data: JSON.stringify({ id: 99, ok: true, value: false }) }));
  listeners.forEach((listener) => listener({ data: JSON.stringify({ id: 1, ok: true, value: true }) }));
  expect(await pushed).toBe(true);
  expect(shell).toBeDefined();
});

test("calls during a renewal share it, and the listeners hear it once", async () => {
  const bridge = fakeBridge();
  const shell = new AppShell(bridge.port);
  const heard = vi.fn();
  shell.onSessionRenewed(heard);
  await Promise.all([shell.renewSession(), shell.renewSession()]);
  expect(bridge.sent.filter((message) => message.type === "webSession")).toHaveLength(1);
  expect(heard).toHaveBeenCalledTimes(1);
});

test("a failed renewal rejects and tells no listener", async () => {
  const shell = new AppShell(fakeBridge({ webSession: { ok: false, error: "log in again" } }).port);
  const heard = vi.fn();
  shell.onSessionRenewed(heard);
  await expect(shell.renewSession()).rejects.toThrow("log in again");
  expect(heard).not.toHaveBeenCalled();
});

test("a step tab reads its id from the app_step cookie and returns to the app link", () => {
  expect(appStepId("theme=dark; app_step=s%201")).toBe("s 1");
  expect(appStepId("theme=dark")).toBeUndefined();
  expect(appStepReturn("s 1", "done")).toBe("io.github.kbirger.clauderc:/step?id=s%201&result=done");
});

test.each([
  [2, true, true],
  [1, true, false],
  [2, false, false],
])("with app version %i and joined %s, the phone can test SSH: %s", async (version, joined, can) => {
  const shell = new AppShell(
    fakeBridge({ hello: { ok: true, value: { version } }, phone: { ok: true, value: { joined } } }).port,
  );
  expect(await shell.canTestSsh()).toBe(can);
});

test.each([
  [{ result: "passed" }, { result: "passed" }],
  [{ result: "denied" }, { result: "denied" }],
  [
    { result: "failed", error: "refused" },
    { result: "failed", error: "refused" },
  ],
  [{ result: "odd" }, { result: "failed" }],
  ["passed", { result: "failed" }],
])("sshTest reads the answer %j", async (value, result) => {
  const bridge = fakeBridge({ sshTest: { ok: true, value } });
  expect(await new AppShell(bridge.port).sshTest("nas", "node1")).toEqual(result);
  expect(bridge.sent[0]).toMatchObject({ type: "sshTest", targetId: "nas", node: "node1" });
});

test("sudoEnroll answers the change and the fingerprint, and refuses an answer without them", async () => {
  const good = new AppShell(
    fakeBridge({ sudoEnroll: { ok: true, value: { changeId: "c1", fingerprint: "ab" } } }).port,
  );
  expect(await good.sudoEnroll("Pixel")).toEqual({ changeId: "c1", fingerprint: "ab" });
  const bad = new AppShell(fakeBridge({ sudoEnroll: { ok: true, value: "yes" } }).port);
  await expect(bad.sudoEnroll()).rejects.toThrow("the app sent no device change");
});
