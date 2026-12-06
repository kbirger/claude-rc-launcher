// Each helper that the wiring makes reaches its user, also as a replacement from a test.
import { expect, test } from "bun:test";
import type { Config } from "../../src/config/parse";
import { clonerFor } from "../../src/dependency-injection/cloner";
import { hubInstanceFeed, nodeInstanceFeed } from "../../src/dependency-injection/feeds";
import { sessionCatalogFor, sessionsParts } from "../../src/dependency-injection/sessions";
import { sshService } from "../../src/dependency-injection/ssh";
import type { Instances } from "../../src/instances";
import type { ChangeSource } from "../../src/shared/PollSource";
import { testHubBus } from "../hubbus";

const cfg = { roots: [] } as Partial<Config> as Config;
const instances = { claudeHome: () => Promise.reject(new Error("none")) } as Partial<Instances> as Instances;
const background = { find: () => Promise.resolve(new Map<string, { pid: number }[]>()) };

function fakeSource(started: string[], name: string): ChangeSource {
  return { start: () => void started.push(name), stop: () => {}, setActive: () => {} };
}

test("the catalog takes the given chains and name memory", () => {
  const chains = {
    link: () => Promise.resolve(),
    observe: () => Promise.resolve(),
    chainOf: () => Promise.resolve([]),
    bridgeOf: () => Promise.resolve(undefined),
  };
  const nameMemory = { resolve: () => Promise.resolve(undefined) };
  const catalog = sessionCatalogFor(cfg, { chains, nameMemory });

  expect(catalog.chains).toBe(chains);
  expect(catalog.nameMemory).toBe(nameMemory);
});

test("the session index and the instance feeds start the given poll source", () => {
  const started: string[] = [];
  sessionsParts(
    { cfg, instances, processReader: { read: () => Promise.resolve(new Map()) } },
    { sessionSource: fakeSource(started, "sessions") },
  ).sessionIndex.start();
  nodeInstanceFeed(
    { instances, background, events: { publish: () => {} } },
    { instanceSource: fakeSource(started, "node") },
  ).start();
  hubInstanceFeed(
    {
      localName: "hub",
      registry: { list: () => [], get: () => undefined },
      presence: { list: () => [] },
      bus: testHubBus(),
      instances,
      background,
      sink: { publish: () => {} },
    },
    { instanceSource: fakeSource(started, "hub") },
  ).start();

  expect(started).toEqual(["sessions", "node", "hub"]);
});

test("the cloner takes the given clone jobs", () => {
  const nothing = () => Promise.reject(new Error("not in this test"));
  const cloner = clonerFor(
    { cfg, run: nothing, identityFor: nothing },
    { jobs: { start: nothing, status: nothing, activeTargets: () => ["/srv/busy"] } },
  );

  expect(cloner.activeClones()).toEqual(["/srv/busy"]);
});

test("the SSH service takes the given maintenance planner", () => {
  const planner = {
    plan: () => {
      throw new Error("the given planner");
    },
  };
  const service = sshService({} as Parameters<typeof sshService>[0], { planner });

  expect(Reflect.get(service, "deps")).toMatchObject({ planner });
});
