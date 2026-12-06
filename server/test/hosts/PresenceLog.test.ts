import { expect, test } from "bun:test";
import { presenceLogger } from "../../src/dependency-injection/hosts";
import type { HubTopics } from "../../src/hosts/hubTopics";
import { PresenceLog } from "../../src/hosts/PresenceLog";
import { MessageBus } from "../../src/shared/MessageBus";

test("PresenceLog writes one line for each host.presence, until the listen ends", () => {
  const bus = new MessageBus<HubTopics>();
  const lines: string[] = [];
  const off = new PresenceLog(
    presenceLogger((line) => {
      lines.push(line);
    }),
  ).listen(bus);

  bus.publish("host.presence", { host: "nas", status: "online", at: "t" });
  off();
  bus.publish("host.presence", { host: "nas", status: "offline", at: "t" });

  expect(lines).toEqual(["host nas: online"]);
});
