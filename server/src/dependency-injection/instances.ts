import type { Config } from "../config/parse";
import type { NodeEvents } from "../hosts/NodeEvents";
import type { NodeInstanceFeed, Instances } from "../instances";
import type { Cloner } from "../instances/cloner";
import { BackgroundSessions } from "../sessions";
import type { IdentityFor } from "../shared/asuser";
import type { ChangeSource, Timers } from "../shared/PollSource";
import { instanceCloner } from "./cloner";
import { nodeInstanceFeed } from "./feeds";
import { replaced } from "./replace";

export interface NodeInstancesDeps {
  cfg: Config;
  /** The backend of the driver. It is for the parts that only read, and for the cloner. */
  base: Instances;
  /** The backend that the feed reads: the one with the SSH link. */
  instances: Instances;
  identityFor?: IdentityFor;
  events?: NodeEvents;
  source?: ChangeSource;
  watchTimers?: Timers;
}

export interface NodeInstancesParts {
  background: BackgroundSessions;
  cloner: Cloner | undefined;
  /** Only a node with an event stream has somewhere to send the list. Not started. */
  instanceFeed: NodeInstanceFeed | undefined;
}

export function nodeInstancesParts(
  deps: NodeInstancesDeps,
  replace: Partial<NodeInstancesParts> = {},
): NodeInstancesParts {
  const { cfg, base, instances, identityFor, events, source, watchTimers } = deps;
  const background = replaced(replace, "background", () => new BackgroundSessions(base));
  const cloner = replaced(replace, "cloner", () => instanceCloner(cfg, base, identityFor));
  const instanceFeed = replaced(
    replace,
    "instanceFeed",
    () =>
      events &&
      nodeInstanceFeed(
        { instances, background, events, ...(watchTimers ? { timers: watchTimers } : {}) },
        source ? { instanceSource: source } : {},
      ),
  );

  return { background, cloner, instanceFeed };
}
