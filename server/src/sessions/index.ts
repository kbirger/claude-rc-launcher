// What other features may import from sessions. A feature imports sessions/ only through this file.
export { LinuxBackground } from "./background/LinuxBackground";
export type {
  BackgroundCommon,
  BackgroundPieces,
  BackgroundPlatform,
  BackgroundTarget,
  ClaudeRun,
  StopResult,
} from "./background/types";
export type { LiveProcess } from "./live";
export { parseRuleEdit } from "./requests";
export type { SessionsEvent, SessionsPayload } from "./SessionIndex";
