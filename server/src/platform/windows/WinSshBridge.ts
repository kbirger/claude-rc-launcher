// The link between the Windows instances and the SSH wiring of the node. The instances are made before the node starts,
// and the SSH wiring needs the node events, so the wiring fills this object in when it is made. Until then an instance
// cannot turn SSH requests on.

/** The refusal until the SSH wiring of the node fills the bridge in. */
function notTurnedOn(): Promise<string> {
  return Promise.resolve("SSH requests are not turned on for this node");
}

/** The refusal of sudo requests until the wiring of the node fills the bridge in. */
function sudoNotTurnedOn(): Promise<string> {
  return Promise.resolve("sudo requests are not turned on for this node");
}

/** Which kinds of request an instance may send on the control pipe. */
export interface InstanceAllow {
  ssh: boolean;
  sudo: boolean;
}

export class WinSshBridge {
  /** The variables of an instance that has SSH or sudo requests on. A new call gives a new token. */
  env?: (instanceId: string, allow: InstanceAllow) => Record<string, string>;
  /** A plain reason when SSH requests cannot work now. Undefined when they can. */
  refusal: () => Promise<string | undefined> = notTurnedOn;
  /** A plain reason when the control pipe cannot carry sudo requests now. Undefined when it can. */
  sudoRefusal: () => Promise<string | undefined> = sudoNotTurnedOn;
}
