import { failureAnswer, identitiesAnswer, signAnswer, successAnswer } from "../agentproto";
import type { AgentRequest } from "../agentproto";
import { bindingHolds } from "../hostbinding";
import type { HostBinding } from "../hostbinding";
import { isPinnedHost, loginProblem } from "../loginrequest";
import type { AgentSession } from "./AgentServer";
import type { GrantTable } from "./GrantTable";
import { GrantEndedError } from "./PendingSigns";
import type { ForwardSign } from "./PendingSigns";
import type { AccessPair, TargetSummary } from "./SshBroker";

/**
 * How long a login waits for the owner. OpenSSH servers close a login after 120 seconds (`LoginGraceTime`), and a client
 * that waits for its agent does not notice. So the agent gives up shortly before that.
 */
const DEFAULT_LOGIN_WAIT_MS = 115_000;

export interface InstanceSessionOptions {
  instanceId: string;
  /** The targets that the node has now. One without `connect` is never offered. */
  targets: () => TargetSummary[];
  grants: Pick<GrantTable, "find" | "remove">;
  /** Waits until the instance has a grant for the target (`SshBroker.connect`). */
  connect: (pair: AccessPair) => Promise<void>;
  /** The signer of a grant (`PendingSigns.forwarder`). */
  sign: (grantId: string, binding: HostBinding) => ForwardSign;
  /** The most time that a login waits for the owner. The access request stays open after it. Default: 115 seconds. */
  loginWaitMs?: number;
}

type SignRequest = Extract<AgentRequest, { type: "sign" }>;
type BindRequest = Extract<AgentRequest, { type: "session-bind" }>;
type ConnectTarget = TargetSummary & Required<Pick<TargetSummary, "connect">>;

/** A login that passed the checks of the agent. */
interface Login {
  targetId: string;
  request: SignRequest;
  binding: HostBinding;
}

/**
 * One client connection of the agent of an instance. It offers a key only on a connection that is bound to the pinned
 * host key of a target, and it signs only a login on that connection. A connection for agent forwarding gets nothing.
 */
export class InstanceSession implements AgentSession {
  /** Set once the client proved which host the connection goes to. */
  private binding: HostBinding | undefined;
  /** A bad or second bind refuses the connection until it closes. */
  private refused = false;
  private left = false;
  /** Rejects when the client leaves. */
  private readonly leaving = Promise.withResolvers<never>();

  constructor(private readonly options: InstanceSessionOptions) {
    // Most connections close while nothing waits.
    this.leaving.promise.catch(() => {});
  }

  async answer(request: AgentRequest): Promise<Uint8Array> {
    this.requireClient();
    if (request.type === "session-bind") return this.bind(request) ? successAnswer() : failureAnswer();
    if (request.type === "identities") return identitiesAnswer(this.identities());
    if (request.type !== "sign") return failureAnswer();
    const login = this.checkedLogin(request);
    return login ? signAnswer(await this.signOrAskAgain(login)) : failureAnswer();
  }

  /** The client left, or the agent stops. A login that waits fails now, and its access request stays. */
  closed(): void {
    this.left = true;
    this.leaving.reject(new Error("the client left"));
  }

  /** Keeps the binding of the connection. False refuses the connection for good. */
  private bind({ hostKey, sessionId, signature, forwarding }: BindRequest): boolean {
    const binding = { hostKey, sessionId, signature };

    if (this.refused || this.binding || forwarding || !bindingHolds(binding)) {
      this.refused = true;
      this.binding = undefined;
      return false;
    }

    this.binding = binding;
    return true;
  }

  /** The targets on the host of the binding. Two accounts on one server share a host key. */
  private offered(): ConnectTarget[] {
    const { binding } = this;
    if (!binding) return [];
    return this.options
      .targets()
      .filter(
        (target): target is ConnectTarget =>
          target.connect !== undefined && isPinnedHost(binding.hostKey, target.connect.hostKey),
      );
  }

  private identities(): { blob: Uint8Array; comment: string }[] {
    return this.offered().map(({ id, connect }) => ({ blob: connect.publicBlob, comment: `claude-rc:${id}` }));
  }

  /** The login of a sign request, or undefined when the hub would refuse it: then the owner gets no prompt. */
  private checkedLogin(request: SignRequest): Login | undefined {
    const { binding } = this;
    const { keyBlob, data } = request;
    const target = this.offered().find(({ connect }) => Buffer.from(connect.publicBlob).equals(keyBlob));
    if (!binding || !target) return undefined;
    const { id, account, connect } = target;
    if (loginProblem({ data, keyBlob, account, hostKey: connect.hostKey, binding })) return undefined;
    return { targetId: id, request, binding };
  }

  /** A grant that ended leads to one more try. A second end is a failure, so there is no loop of prompts. */
  private async signOrAskAgain(login: Login): Promise<Uint8Array> {
    try {
      return await this.sign(login);
    } catch (error) {
      if (!(error instanceof GrantEndedError)) throw error;
      return await this.sign(login);
    }
  }

  private async sign({ targetId, request, binding }: Login): Promise<Uint8Array> {
    // Also before a second try: the client can have left while the hub answered.
    this.requireClient();
    const { grants, sign } = this.options;
    const grantId = await this.grantFor(targetId);

    try {
      return await this.whileHere(sign(grantId, binding)(request.keyBlob, request.data, request.flags));
    } catch (error) {
      if (error instanceof GrantEndedError) grants.remove(grantId);
      throw error;
    }
  }

  /** The grant of the instance for the target. Without one, it asks and waits for the owner. */
  private async grantFor(targetId: string): Promise<string> {
    const { instanceId, grants, connect } = this.options;
    const active = grants.find(instanceId, targetId);
    if (active !== undefined) return active;
    await this.whileHere(this.withinLoginTime(connect({ instanceId, targetId })));
    const approved = grants.find(instanceId, targetId);
    if (approved === undefined) throw new GrantEndedError("the grant ended before the login");
    return approved;
  }

  /** The result of `work`. Fails when the server would have closed the login by now. */
  private withinLoginTime(work: Promise<void>): Promise<void> {
    const late = Promise.withResolvers<never>();
    // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
    const timer = setTimeout(() => {
      late.reject(new Error("the owner did not answer in time for this login"));
    }, this.options.loginWaitMs ?? DEFAULT_LOGIN_WAIT_MS);

    return Promise.race([work, late.promise]).finally(() => {
      clearTimeout(timer);
    });
  }

  /** The result of `work`. Fails when the client leaves before it, or at the same moment. */
  private async whileHere<T>(work: Promise<T>): Promise<T> {
    const result = await Promise.race([work, this.leaving.promise]);
    this.requireClient();
    return result;
  }

  private requireClient(): void {
    if (this.left) throw new Error("the client left");
  }
}
