// Each helper that the wiring makes reaches its user, also as a replacement from a test.
import { Subject } from "rxjs";
import { expect, test } from "bun:test";
import type { Config } from "../../src/config/parse";
import { clonerFor } from "../../src/dependency-injection/cloner";
import { hubInstanceFeed, nodeInstanceFeed } from "../../src/dependency-injection/feeds";
import { sessionCatalogFor, sessionsParts } from "../../src/dependency-injection/sessions";
import { sshService } from "../../src/dependency-injection/ssh";
import type { WatchBeat } from "../../src/hosts/nodeTopics";
import type { Instances } from "../../src/instances";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";
import { testHubBus } from "../hubbus";
import { noLoginSpawner } from "../support";

const cfg = { roots: [] } as Partial<Config> as Config;
const instances = { claudeHome: () => Promise.reject(new Error("none")) } as Partial<Instances> as Instances;
const background = { find: () => Promise.resolve(new Map<string, { pid: number }[]>()) };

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

test("the session index and the instance feeds follow the given heartbeats", () => {
  const scheduler = new TimersScheduler(fakeTimers());
  const sessionBeats = new Subject<WatchBeat>();
  // No beat comes in this test. As `never`, the beats fit the type of the topic that the feed asks for.
  const nodeBeats = new Subject<never>();
  const hubBus = testHubBus();
  const parts = sessionsParts({
    cfg,
    instances,
    processReader: { read: () => Promise.resolve(new Map()) },
    beats: sessionBeats,
    beat: () => {},
    pollScheduler: scheduler,
  });
  parts.sessionIndex.start();
  const nodeFeed = nodeInstanceFeed({
    instances,
    background,
    events: { publish: () => {}, on: () => nodeBeats },
    scheduler,
  });
  nodeFeed.start();
  const hubFeed = hubInstanceFeed({
    localName: "hub",
    registry: { list: () => [], get: () => undefined },
    presence: { list: () => [] },
    bus: hubBus,
    instances,
    background,
    sink: { publish: () => {} },
  });
  hubFeed.start();

  expect([sessionBeats.observed, nodeBeats.observed, hubBus.open("instances.watch")]).toEqual([true, true, 1]);
  parts.sessionIndex.stop();
  nodeFeed.stop();
  hubFeed.stop();
  expect([sessionBeats.observed, nodeBeats.observed, hubBus.open("instances.watch")]).toEqual([false, false, 0]);
});

test("the cloner takes the given clone jobs", () => {
  const nothing = () => Promise.reject(new Error("not in this test"));
  const cloner = clonerFor(
    { cfg, run: nothing, identityFor: nothing, spawnLogin: noLoginSpawner },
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
