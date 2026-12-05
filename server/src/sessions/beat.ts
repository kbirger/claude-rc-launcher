/*
 * The hub heartbeat. While at least one viewer is open, the hub tells every node that somebody watches the session list:
 * `POST /api/sessions/watch` on each online node and a direct beat on the local flag. One loop serves all viewers.
 */
import { HeartbeatLoop } from "./HeartbeatLoop";
import type { BeatLoop, BeatOptions } from "./HeartbeatLoop";

export { BEAT_MS } from "./HeartbeatLoop";
export type { BeatLoop } from "./HeartbeatLoop";

export function createBeatLoop(options: BeatOptions): BeatLoop {
  return new HeartbeatLoop(options);
}
