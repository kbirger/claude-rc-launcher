import type { SchedulerLike } from "rxjs";
import type { Config } from "../config/parse";
import type { NodeBus } from "../hosts/nodeTopics";
import type { NodeInstanceFeed, Instances } from "../instances";
import type { Cloner } from "../instances/cloner";
import { BackgroundSessions } from "../sessions";
import type { IdentityFor } from "../shared/asuser";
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
  /** Where the feed publishes the instance list and reads the heartbeats. Without it, the node has no feed. */
  sink?: Pick<NodeBus, "publish" | "on">;
  /** The clock of the poll and of the watch window. Default: systemScheduler. */
  pollScheduler?: SchedulerLike;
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
  const { cfg, base, instances, identityFor, sink, pollScheduler } = deps;
  const background = replaced(replace, "background", () => new BackgroundSessions(base));
  const cloner = replaced(replace, "cloner", () => instanceCloner(cfg, base, identityFor));
  const instanceFeed = replaced(
    replace,
    "instanceFeed",
    () =>
      sink &&
      nodeInstanceFeed({ instances, background, events: sink, ...(pollScheduler ? { scheduler: pollScheduler } : {}) }),
  );

  return { background, cloner, instanceFeed };
}
