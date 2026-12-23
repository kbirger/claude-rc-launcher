import type { Config } from "../config/parse";
import { InstanceWriteGuard, runAsPolicyFor } from "../instances";
import type { Instances } from "../instances";
import type { Cloner } from "../instances/cloner";
import { InstanceList } from "../instances/InstanceList";
import { InstanceStarter } from "../instances/InstanceStarter";
import type { BackgroundLookup } from "../instances/memorylist";
import { currentActor } from "../roles";
import type { BackgroundPlatform } from "../sessions";
import { RuleEditor } from "../sessions/RuleEditor";
import { SessionBackground } from "../sessions/SessionBackground";
import type { Runner } from "../shared/runner";

/** The objects that the instance, session and permission routes of one host work on. */
export interface HostRouteObjects {
  starter: Pick<InstanceStarter, "start">;
  list: Pick<InstanceList, "read">;
  sessionBackground: Pick<SessionBackground, "logged" | "start" | "stop">;
  run: Runner;
  editor: Pick<RuleEditor, "run">;
  /** Refuses writes to an instance whose account the request in progress may not run as. */
  writeGuard: Pick<InstanceWriteGuard, "checkWrite">;
}

export interface HostRouteDeps {
  cfg: Config;
  /** The backend with the SSH link. */
  instances: Instances;
  background: BackgroundLookup;
  cloner: Cloner | undefined;
  backgroundPlatform: BackgroundPlatform | undefined;
  /** Runs a command on this machine. It comes from the driver. */
  run: Runner;
}

export function hostRouteObjects(deps: HostRouteDeps): HostRouteObjects {
  const { cfg, instances, background, cloner, backgroundPlatform, run } = deps;

  return {
    starter: new InstanceStarter({ instances, roots: cfg.roots, cloner }),
    list: new InstanceList(instances, background),
    sessionBackground: new SessionBackground({ instances, platform: backgroundPlatform, run }),
    run,
    editor: new RuleEditor({
      log: (line) => {
        console.log(line);
      },
    }),
    writeGuard: new InstanceWriteGuard(instances, runAsPolicyFor(cfg, currentActor), cfg.serviceUser),
  };
}
