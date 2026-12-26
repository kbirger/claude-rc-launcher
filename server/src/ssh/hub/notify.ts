import { plain } from "../../push";
import type { PushMessage } from "../../push";
import type { Target } from "../TargetStore";
import type { Grant, MaintenanceAction } from "./GrantStore";

const MAX_REASON_CHARS = 120;

/** The page that opens the approval of one grant, for a tap on its notification. */
const approvalUrl = (grant: Grant): string => `/access?grant=${encodeURIComponent(grant.id)}`;

/**
 * The push message for a new SSH request. It holds the target, the instance, the minutes and the cut reason. It holds
 * no key, no host key and no address. A request that an SSH connection started has no reason: the message holds the
 * instance and the target only.
 */
export function requestMessage(grant: Grant, target: Target, instanceName: string): PushMessage {
  const [targetName, instance] = [plain(target.id, 80), plain(instanceName, 80)];
  const reason = grant.reason ? `: ${plain(grant.reason, MAX_REASON_CHARS)}` : "";
  return {
    title: "SSH access requested",
    body:
      grant.trigger === "connect"
        ? `${instance} is connecting to ${targetName}`
        : `${targetName} on ${instance}, ${grant.minutes} min${reason}`,
    url: approvalUrl(grant),
    tag: `ssh-${grant.id}`,
    grantId: grant.id,
  };
}

const MAINTENANCE_BODY: Record<MaintenanceAction, string> = {
  sources: "change of nodes",
  uninstall: "remove the key lines (retire)",
  install: "put the key line back",
};

/**
 * The push message for a new maintenance request. The body holds the target id and a fixed sentence for the action.
 * It holds no address, no node list, no reason and no secret.
 */
export function maintenanceMessage(grant: Grant, target: Target): PushMessage {
  const action = grant.maintenance?.action;
  return {
    title: "SSH maintenance requested",
    body: `${plain(target.id, 80)}: ${action ? MAINTENANCE_BODY[action] : "maintenance"}`,
    url: approvalUrl(grant),
    tag: `ssh-${grant.id}`,
    grantId: grant.id,
  };
}

/**
 * The push message that closes the notification of a grant on every device. It holds the tag, the grant id and the
 * close flag, with a fixed title and no body. It holds no target, no reason and no secret.
 */
export function closeMessage(grant: Grant): PushMessage {
  return {
    title: "SSH request answered",
    body: "",
    url: "/access",
    tag: `ssh-${grant.id}`,
    grantId: grant.id,
    close: true,
  };
}

export interface RequestNotifierOptions {
  send: (message: PushMessage) => unknown;
  /** The instances of a node, or `undefined` when the node is unknown. A throw or a slow answer means no name. */
  listInstances: (nodeId: string) => Promise<{ id: string; name: string }[]> | undefined;
  /** True while the grant is still `pending`. When it is not, the request push is skipped (a close was sent). */
  isPending?: (grantId: string) => boolean;
  timeoutMs?: number;
  /** For a failed lookup: it never gets a secret. */
  onError?: (text: string) => void;
}

/** The name of the instance in the answer of the node, or its id when the answer holds no name. */
function instanceNameIn(list: { id: string; name: string }[] | undefined, instanceId: string): string {
  const found = Array.isArray(list) ? list.find((item) => item.id === instanceId) : undefined;
  return typeof found?.name === "string" && found.name ? found.name : instanceId;
}

/**
 * Makes the notifier of the SSH service: it looks up the name of the instance and sends the push. The lookup runs
 * after the request is stored and never fails it. When the lookup fails, is slow or finds nothing, the message names
 * the instance by its id.
 */
export function createRequestNotifier(options: RequestNotifierOptions): (grant: Grant, target: Target) => void {
  const timeoutMs = options.timeoutMs ?? 3000;

  const lookup = async (grant: Grant): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const pending = options.listInstances(grant.nodeId);
      if (!pending) return grant.instanceId;
      const timeout = new Promise<undefined>((resolve) => {
        // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
        timer = setTimeout(() => {
          resolve(undefined);
        }, timeoutMs);
      });
      return instanceNameIn(await Promise.race([pending, timeout]), grant.instanceId);
    } catch (error) {
      options.onError?.(error instanceof Error ? error.message : String(error));
      return grant.instanceId;
    } finally {
      clearTimeout(timer);
    }
  };

  return (grant, target) => {
    void lookup(grant)
      .then((name) =>
        options.isPending && !options.isPending(grant.id)
          ? undefined
          : options.send(requestMessage(grant, target, name)),
      )
      .catch((error: unknown) => {
        options.onError?.(error instanceof Error ? error.message : String(error));
      });
  };
}

/** Makes the notifier of a maintenance request. It sends nothing when the grant is no longer pending. A failed send goes to `onError`. */
export function createMaintenanceNotifier(options: {
  send: (message: PushMessage) => unknown;
  isPending?: (grantId: string) => boolean;
  onError?: (text: string) => void;
}): (grant: Grant, target: Target) => void {
  const fail = (error: unknown) => options.onError?.(error instanceof Error ? error.message : String(error));

  return (grant, target) => {
    try {
      if (options.isPending && !options.isPending(grant.id)) return;
      void Promise.resolve(options.send(maintenanceMessage(grant, target))).catch(fail);
    } catch (error) {
      fail(error);
    }
  };
}
