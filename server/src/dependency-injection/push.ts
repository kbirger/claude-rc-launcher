import path from "node:path";
import type { Config } from "../config/parse";
import { PushService } from "../push/PushService";
import { audit } from "./audit";
import { replaced } from "./replace";

export interface PushParts {
  push: PushService | undefined;
}

export function pushParts(cfg: Config, replace: Partial<PushParts> = {}): PushParts {
  return {
    push: replaced(
      replace,
      "push",
      () => new PushService({ dir: path.join(cfg.stateDir, "push"), subject: cfg.publicUrl, audit }),
    ),
  };
}
