import { expect, test } from "vitest";
import type { HostInfo } from "../hosts";
import type { UpdateEntry } from "./api";
import { BY_HAND_NODE, bannerModel, pruneCallErrors, type BannerItem } from "./updatebanner";

// These tests pin each state of the banner model: which items it gives, with which fields and in which order.

const now = new Date("2026-11-09T12:00:00Z");
const hub = (item: Partial<HostInfo> = {}): HostInfo => ({
  id: "local",
  name: "local",
  status: "ok",
  version: "1.2.0",
  clientVersion: "1.2.0",
  ...item,
});
const node = (item: Partial<HostInfo> = {}): HostInfo => ({
  id: "n1",
  name: "node one",
  status: "ok",
  version: "1.2.0",
  ...item,
});
const entry = (item: Partial<UpdateEntry>): UpdateEntry => ({
  host: "local",
  startedAt: "2026-11-09T11:58:00Z",
  startedBy: "me",
  from: "1.1.0",
  status: "updated",
  ...item,
});
const model = (hosts: HostInfo[], updates: UpdateEntry[] = [], latestError = false) =>
  bannerModel({ hosts, updates, latestError, now });
const kinds = (items: BannerItem[]) => items.map((item) => item.kind);
const staleHub = (item: Partial<HostInfo> = {}) => hub({ stale: true, target: "1.3.0", ...item });
const staleNode = (item: Partial<HostInfo> = {}) => node({ stale: true, target: "1.3.0", ...item });

test("every kind of item comes in a fixed order", () => {
  const hosts = [
    staleHub({ version: "dev" }),
    staleNode(),
    node({ id: "n2", name: "node two", status: "offline" }),
    node({ id: "n3", name: "node three", definition: { installed: 1, required: 2 } }),
    node({ id: "n4", name: "node four", version: "1.1.0" }),
    node({ id: "n5", name: "node five" }),
  ];
  const updates = [
    entry({ host: "n5", status: "running", finishedAt: undefined }),
    entry({ host: "n2", status: "failed", error: "404 not found" }),
    entry({ host: "n3", status: "updated", warning: "blueprint failed" }),
    entry({ host: "local", finishedAt: "2026-11-09T11:59:00Z" }),
    entry({ host: "n6", status: "failed", error: "boom" }),
  ];
  expect(kinds(model(hosts, updates, true))).toEqual([
    "updating",
    "hub-update",
    "node-update",
    "nodes-after-hub",
    "hub-local-build",
    "by-hand",
    "by-hand",
    "offline-after-hub-update",
    "failed",
    "warning",
    "reinstall-service",
    "latest-unknown",
  ]);
});

test("running entries give updating items in the order of the entries, with the name or the id of the host", () => {
  const updates = [
    entry({ host: "n1", status: "running", step: "installing", stepDetail: "x" }),
    entry({ host: "ghost", status: "running" }),
  ];
  expect(model([hub(), node()], updates)).toEqual([
    { kind: "updating", host: "n1", name: "node one", step: "installing: x" },
    { kind: "updating", host: "ghost", name: "ghost" },
  ]);
});

test("a finished entry gives no updating item", () => {
  expect(kinds(model([hub(), node()], [entry({ host: "n1", status: "up-to-date" })]))).toEqual([]);
});

test("a running hub update hides hub-update, node-update and nodes-after-hub", () => {
  const hosts = [staleHub(), staleNode(), node({ id: "n2", name: "node two", version: "1.1.0" })];
  const running = entry({ status: "running" });
  expect(kinds(model(hosts, [running]))).toEqual(["updating"]);
});

test("a node update that runs hides that node only", () => {
  const hosts = [hub(), staleNode(), staleNode({ id: "n2", name: "node two" })];
  const items = model(hosts, [entry({ host: "n1", status: "running" })]);
  expect(items).toEqual([
    { kind: "updating", host: "n1", name: "node one" },
    { kind: "node-update", hosts: [{ id: "n2", name: "node two", target: "1.3.0" }] },
  ]);
});

test("a stale hub whose target is a test build is not offered an update", () => {
  expect(model([hub({ stale: true, target: "1.3.0-test.main.abc1234" })])).toEqual([]);
});

test("a stale hub without a target is not offered an update", () => {
  expect(model([hub({ stale: true })])).toEqual([]);
});

test("a hub that is not stale gives no hub-update", () => {
  expect(model([hub({ target: "1.3.0" })])).toEqual([]);
});

test("a stale node that is offline or not stale is not offered an update", () => {
  const hosts = [hub(), staleNode({ status: "offline" }), node({ id: "n2", target: "1.3.0" })];
  expect(model(hosts)).toEqual([]);
});

test("all nodes that can update come in one node-update item", () => {
  const hosts = [hub(), staleNode(), staleNode({ id: "n2", name: "node two", target: "1.4.0" })];
  expect(model(hosts)).toEqual([
    {
      kind: "node-update",
      hosts: [
        { id: "n1", name: "node one", target: "1.3.0" },
        { id: "n2", name: "node two", target: "1.4.0" },
      ],
    },
  ]);
});

test("a node on a test build is offered a release at or above its number only", () => {
  const build = "1.4.0-test.main.abc1234";
  const older = node({ version: build, stale: true, target: "1.3.0" });
  const same = node({ id: "n2", name: "node two", version: build, stale: true, target: "1.4.0" });
  expect(model([hub(), older, same])).toEqual([
    { kind: "node-update", hosts: [{ id: "n2", name: "node two", target: "1.4.0" }] },
  ]);
});

test("a node whose client is on a test build is judged by the client too", () => {
  const client = "1.4.0-test.main.abc1234";
  const older = node({ clientVersion: client, stale: true, target: "1.2.0" });
  expect(model([hub(), older])).toEqual([]);
});

test("a stale hub names the nodes that wait for it, by their names", () => {
  const hosts = [
    staleHub(),
    node({ id: "n2", name: "node two", version: "1.1.0" }),
    node({ id: "n3", name: "node three", clientVersion: "1.1.0" }),
  ];
  expect(model(hosts)[1]).toEqual({ kind: "nodes-after-hub", hosts: ["node two", "node three"] });
});

test("a node that waits for the hub is left out when it is offline, current or already offered an update", () => {
  const hosts = [
    staleHub(),
    node({ id: "n2", name: "node two", version: "1.1.0", status: "offline" }),
    node({ id: "n3", name: "node three", version: "1.3.0" }),
    staleNode({ id: "n4", name: "node four", version: "1.1.0" }),
  ];
  expect(kinds(model(hosts))).toEqual(["hub-update", "node-update"]);
});

test("a node that updates now does not wait for the hub", () => {
  const hosts = [staleHub(), node({ id: "n2", name: "node two", version: "1.1.0" })];
  const updates = [entry({ host: "n2", status: "running" })];
  expect(kinds(model(hosts, updates))).toEqual(["updating", "hub-update"]);
});

test("nobody waits for a hub that is not stale", () => {
  const hosts = [hub({ target: "1.3.0" }), node({ version: "1.1.0" })];
  expect(model(hosts)).toEqual([]);
});

test("a hub on a version that cannot be compared gives hub-local-build", () => {
  expect(model([hub({ version: "dev" })])).toEqual([{ kind: "hub-local-build" }]);
});

test("a node on a version that cannot be compared gives no hub-local-build", () => {
  expect(model([hub(), node({ version: "dev" })])).toEqual([]);
});

test("no hub gives no hub items", () => {
  expect(model([node()])).toEqual([]);
});

test("a hub that updated a moment ago and is still stale gives by-hand, from the finish time", () => {
  const updates = [entry({ startedAt: "2026-11-09T11:00:00Z", finishedAt: "2026-11-09T11:55:00Z" })];
  const items = model([staleHub()], updates);
  expect(kinds(items)).toEqual(["hub-update", "by-hand"]);
  expect(items[1]).toMatchObject({ kind: "by-hand", host: "local" });
});

test("by-hand for the hub uses the start time when the entry has no finish time", () => {
  const items = model([staleHub()], [entry({ startedAt: "2026-11-09T11:55:00Z" })]);
  expect(kinds(items)).toEqual(["hub-update", "by-hand"]);
});

test("by-hand for the hub ends 10 minutes after the update", () => {
  const updates = [entry({ finishedAt: "2026-11-09T11:49:59Z" })];
  expect(kinds(model([staleHub()], updates))).toEqual(["hub-update"]);
});

test("a hub that updated and is not stale gives no by-hand", () => {
  expect(model([hub()], [entry({})])).toEqual([]);
});

test("a hub that failed gives failed and no by-hand", () => {
  const updates = [entry({ status: "failed", error: "404 not found" })];
  expect(model([hub()], updates)).toEqual([{ kind: "failed", host: "local", error: "404 not found", id: "local" }]);
});

test("a node that failed with not found gives by-hand", () => {
  const updates = [entry({ host: "n1", status: "failed", error: "Asset Not Found" })];
  expect(model([hub(), node()], updates)).toEqual([{ kind: "by-hand", host: "node one", message: BY_HAND_NODE }]);
});

test("a node that failed with 404 gives by-hand and no failed item", () => {
  const updates = [entry({ host: "n1", status: "failed", error: "got 404" })];
  expect(kinds(model([hub(), node()], updates))).toEqual(["by-hand"]);
});

test("a node that failed with another error gives failed", () => {
  const updates = [entry({ host: "n1", status: "failed", error: "disk full" })];
  expect(model([hub(), node()], updates)).toEqual([{ kind: "failed", host: "node one", error: "disk full", id: "n1" }]);
});

test("a failed client update is failed even with 404", () => {
  const updates = [entry({ host: "n1", status: "failed", error: "The client update failed: 404" })];
  expect(kinds(model([hub(), node()], updates))).toEqual(["failed"]);
});

test("a node that failed with 404 but is not marked failed gives no by-hand", () => {
  const updates = [entry({ host: "n1", status: "unknown", error: "404" })];
  expect(kinds(model([hub(), node()], updates))).toEqual(["failed"]);
});

test("a failed entry without an error gives nothing", () => {
  expect(model([hub(), node()], [entry({ host: "n1", status: "failed" })])).toEqual([]);
});

test("an unknown entry gives failed only when it has an error", () => {
  const updates = [entry({ host: "n1", status: "unknown" }), entry({ host: "n2", status: "unknown", error: "lost" })];
  expect(model([hub(), node()], updates)).toEqual([{ kind: "failed", host: "n2", error: "lost", id: "n2" }]);
});

test("a rolled back entry gives failed with its error or the default text", () => {
  const updates = [
    entry({ host: "n1", status: "rolled back", error: "bad" }),
    entry({ host: "n2", status: "rolled back" }),
  ];
  expect(model([hub(), node()], updates)).toEqual([
    { kind: "failed", host: "node one", error: "bad", id: "n1" },
    {
      kind: "failed",
      host: "n2",
      error: "the new version did not start, the old version was restored",
      id: "n2",
    },
  ]);
});

test("an updated or up-to-date entry gives no failed item", () => {
  const updates = [entry({ host: "n1" }), entry({ host: "n2", status: "up-to-date" })];
  expect(model([hub(), node()], updates)).toEqual([]);
});

test("a hub that updated 10 minutes ago and has an offline node gives offline-after-hub-update", () => {
  const updates = [entry({ finishedAt: "2026-11-09T11:50:00Z" })];
  const hosts = [hub(), node({ status: "offline" }), node({ id: "n2", name: "node two", status: "offline" })];
  expect(model(hosts, updates)).toEqual([{ kind: "offline-after-hub-update", hosts: ["node one", "node two"] }]);
});

test("offline-after-hub-update needs a finished hub update and an offline host", () => {
  const offline = node({ status: "offline" });
  expect(model([hub(), offline], [entry({ finishedAt: undefined })])).toEqual([]);
  expect(model([hub(), node()], [entry({ finishedAt: "2026-11-09T11:59:00Z" })])).toEqual([]);
  expect(model([hub(), offline], [entry({ status: "failed", finishedAt: "2026-11-09T11:59:00Z" })])).toEqual([]);
});

test("a warning shows for a finished entry with its host name and id", () => {
  const updates = [entry({ host: "n1", warning: "blueprint failed" })];
  expect(model([hub(), node()], updates)).toEqual([
    { kind: "warning", host: "node one", warning: "blueprint failed", id: "n1" },
  ]);
});

test("a warning that the machine still checks is marked as waiting", () => {
  const updates = [entry({ host: "n1", warning: "authentik: waiting", authentikCheck: "c1" })];
  expect(model([hub(), node()], updates)).toEqual([
    { kind: "warning", host: "node one", warning: "authentik: waiting", id: "n1", waiting: true },
  ]);
});

test("a failed entry with a warning gives failed and then warning", () => {
  const updates = [entry({ host: "n1", status: "failed", error: "boom", warning: "careful" })];
  expect(kinds(model([hub(), node()], updates))).toEqual(["failed", "warning"]);
});

test("an entry with no warning gives no warning item", () => {
  expect(model([hub(), node()], [entry({ host: "n1" })])).toEqual([]);
});

test("a node with an old service definition gives one reinstall-service item with all such nodes", () => {
  const old = { installed: 1, required: 2 };
  const hosts = [
    hub({ definition: old }),
    node({ definition: old }),
    node({ id: "n2", name: "node two", definition: old }),
  ];
  expect(model(hosts)).toEqual([{ kind: "reinstall-service", hosts: ["node one", "node two"] }]);
});

test("a node with a current definition, no definition or a status other than ok gives no reinstall-service", () => {
  const hosts = [
    node({ definition: { installed: 2, required: 2 } }),
    node({ id: "n2", name: "node two" }),
    node({ id: "n3", name: "node three", status: "offline", definition: { installed: 1, required: 2 } }),
  ];
  expect(model([hub(), ...hosts])).toEqual([]);
});

test("latestError gives latest-unknown last", () => {
  expect(kinds(model([staleHub()], [], true))).toEqual(["hub-update", "latest-unknown"]);
});

const callError = { error: "call failed", at: Date.parse("2026-11-09T11:30:00Z") };

test("a call error for a stale host stays", () => {
  const hosts = [node({ stale: true })];
  expect(pruneCallErrors({ "node one": callError }, hosts, [], now)).toEqual({ "node one": callError });
});

test("a call error for a host that is not known goes", () => {
  expect(pruneCallErrors({ ghost: callError }, [node({ stale: true })], [], now)).toEqual({});
});

test("a call error for a host that is no longer stale goes", () => {
  expect(pruneCallErrors({ "node one": callError }, [node({ stale: false })], [], now)).toEqual({});
});

test("a call error for a host that updates now goes", () => {
  const updates = [entry({ host: "n1", status: "running" })];
  expect(pruneCallErrors({ "node one": callError }, [node({ stale: true })], updates, now)).toEqual({});
});

test("a call error goes when the host finished an update after the call", () => {
  const updates = [entry({ host: "n1", finishedAt: "2026-11-09T11:40:00Z" })];
  expect(pruneCallErrors({ "node one": callError }, [node({ stale: true })], updates, now)).toEqual({});
});

test("a call error goes when an up-to-date entry started after the call and has no finish time", () => {
  const updates = [entry({ host: "n1", status: "up-to-date", startedAt: "2026-11-09T11:40:00Z" })];
  expect(pruneCallErrors({ "node one": callError }, [node({ stale: true })], updates, now)).toEqual({});
});

test("a call error stays when the host finished an update before the call", () => {
  const updates = [entry({ host: "n1", finishedAt: "2026-11-09T11:20:00Z" })];
  const kept = pruneCallErrors({ "node one": callError }, [node({ stale: true })], updates, now);
  expect(kept).toEqual({ "node one": callError });
});

test("a call error stays when the last entry failed, even after the call", () => {
  const updates = [entry({ host: "n1", status: "failed", finishedAt: "2026-11-09T11:40:00Z" })];
  const kept = pruneCallErrors({ "node one": callError }, [node({ stale: true })], updates, now);
  expect(kept).toEqual({ "node one": callError });
});

test("pruning keeps the call errors that stay and drops the rest", () => {
  const hosts = [node({ stale: true }), node({ id: "n2", name: "node two", stale: false })];
  const kept = pruneCallErrors({ "node one": callError, "node two": callError, ghost: callError }, hosts, [], now);
  expect(Object.keys(kept)).toEqual(["node one"]);
});
