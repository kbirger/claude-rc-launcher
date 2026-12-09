import type { Instances } from "../../instances";
import type { BackgroundCommon, BackgroundPieces, BackgroundPlatform, BackgroundTarget } from "../../sessions";
import type { HostPlatform } from "../../shared/HostPlatform";
import { linuxStopper, userRunner } from "./background";

/** Background sessions on Linux: Claude Code runs as the instance user, and the signal goes as that user. */
export class LinuxBackground implements BackgroundPlatform {
  /** An instance for a host with /proc, else undefined: the background routes of that host answer 501. */
  static forHost(host: HostPlatform): LinuxBackground | undefined {
    return host.procfs ? new LinuxBackground() : undefined;
  }

  /** Needs the identity of the instance user and a daemon step of the instances. Otherwise this host cannot run it. */
  pieces(target: BackgroundTarget, instances: Instances, common: BackgroundCommon): BackgroundPieces | undefined {
    const { identity, claudeBin, user } = target;
    if (!identity || !instances.ensureDaemon) return undefined;
    const ensure = instances.ensureDaemon.bind(instances);
    const { run, stillLive, sleep } = common;

    return {
      run: userRunner(identity, claudeBin, run),
      // The signal goes as the instance user, and only to Claude Code of that user.
      stopPid: linuxStopper({ identity, claudeBin, run, stillLive, sleep }),
      ensureDaemon: () => ensure(user),
      ownDaemonFails: true,
    };
  }
}
