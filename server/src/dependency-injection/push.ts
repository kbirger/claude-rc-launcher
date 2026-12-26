import path from "node:path";
import type { Config } from "../config/parse";
import type { PushMessage } from "../push";
import { PushService } from "../push/PushService";
import { audit } from "./audit";
import { replaced } from "./replace";

/** Sends a message to the devices of admins only. SSH and sudo requests use it, because only an admin can answer them. */
export const pushToAdmins =
  (push: Pick<PushService, "send">) =>
  (message: PushMessage): Promise<void> =>
    push.send(message, { role: "admin" });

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
