import { plain } from "../../push";
import type { PushMessage } from "../../push";
import type { PendingSudo } from "./SudoPending";

const MAX_REASON_CHARS = 120;

/**
 * The push message for a new sudo request. It holds the node, the instance and the cut reason. It never holds the
 * command or the nonce: the authentik page is the only place that shows the command.
 */
export function sudoRequestMessage(pending: PendingSudo, nodeName: string, instanceName: string): PushMessage {
  const reason = pending.reason ? `: ${plain(pending.reason, MAX_REASON_CHARS)}` : "";
  return {
    title: "Sudo approval requested",
    body: `${plain(nodeName, 80)} on ${plain(instanceName, 80)}${reason}`,
    // Not the authentik link: it holds the whole request, which is too long for a push and is for the owner's page only.
    url: `/sudo/open/${pending.id}`,
    tag: `sudo-${pending.id}`,
    sudoRequestId: pending.id,
  };
}

/** The push message that closes the notification of a request on every device. A fixed title and no body. */
export function sudoCloseMessage(pending: PendingSudo): PushMessage {
  return {
    title: "Sudo request answered",
    body: "",
    url: "/",
    tag: `sudo-${pending.id}`,
    sudoRequestId: pending.id,
    close: true,
  };
}
