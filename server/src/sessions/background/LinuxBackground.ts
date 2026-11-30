import type { Instances } from "../../instances";
import { linuxStopper, userRunner } from "./linux";
import type { BackgroundCommon, BackgroundPieces, BackgroundPlatform, BackgroundTarget } from "./types";

/** Background sessions on Linux: Claude Code runs as the instance user, and the signal goes as that user. */
export class LinuxBackground implements BackgroundPlatform {
  /** Needs the identity of the instance user and a daemon step of the instances. Otherwise this host cannot run it. */
  pieces(target: BackgroundTarget, instances: Instances, common: BackgroundCommon): BackgroundPieces | undefined {
    const { identity, claudeBin, user } = target;
    if (!identity || !instances.ensureDaemon) return undefined;
    const ensure = instances.ensureDaemon.bind(instances);
    const { run, stillLive, sleep } = common;

    return {
      run: userRunner(identity, claudeBin),
      // The signal goes as the instance user, and only to Claude Code of that user.
      stopPid: linuxStopper({ identity, claudeBin, run, stillLive, sleep }),
      ensureDaemon: () => ensure(user),
      ownDaemonFails: true,
    };
  }
}
