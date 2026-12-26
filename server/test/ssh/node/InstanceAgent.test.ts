import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeEvent } from "../../../src/hosts/NodeStreamState";
import { failureAnswer, identitiesAnswer, publicKeyBlob, signAnswer, successAnswer } from "../../../src/ssh/agentproto";
import type { HostBinding } from "../../../src/ssh/hostbinding";
import type { AgentTransport, ConnectionHandler, RawConnection } from "../../../src/ssh/node/agenttransport";
import { GrantTable } from "../../../src/ssh/node/GrantTable";
import { InstanceAgent } from "../../../src/ssh/node/InstanceAgent";
import { PendingSigns } from "../../../src/ssh/node/PendingSigns";
import { SshBroker } from "../../../src/ssh/node/SshBroker";
import type { AccessResult, TargetSummary } from "../../../src/ssh/node/SshBroker";
import { UnixAgentTransport } from "../../../src/ssh/node/UnixAgentTransport";
import { newNodeBus, onNodeEvent } from "../../nodebus";
import { defined } from "../../support";
import {
  bindingOf,
  bytes,
  ed25519HostKey,
  HOST_BOUND,
  pinnedLine,
  RECORDED,
  sessionIdOf,
  sshText,
  userauth,
} from "../loginvectors";
import type { TestHostKey } from "../loginvectors";

const SIGNATURE = new Uint8Array(64).fill(9);
const SIGNED = signAnswer(SIGNATURE);
const ACCESS: AccessResult = { socket: "/s", config: "/c", endsAt: 5 };

const router = ed25519HostKey();
const elsewhere = ed25519HostKey();
const adminKey = publicKeyBlob(new Uint8Array(32).fill(1));
const backupKey = publicKeyBlob(new Uint8Array(32).fill(2));
const nasKey = publicKeyBlob(new Uint8Array(32).fill(3));

const target = (id: string, account: string, publicBlob: Uint8Array, host: TestHostKey): TargetSummary => ({
  id,
  account,
  address: "192.168.1.1",
  connect: { port: 22, publicBlob, hostKey: pinnedLine(host) },
});

/** One Unix frame: the length and the payload. */
const framed = (...parts: Uint8Array[]) => sshText(bytes(...parts));
const LIST = framed(Uint8Array.of(11));
const bind = ({ hostKey, sessionId, signature }: HostBinding, forwarding = 0) =>
  framed(
    Uint8Array.of(27),
    sshText("session-bind@openssh.com"),
    sshText(hostKey),
    sshText(sessionId),
    sshText(signature),
    Uint8Array.of(forwarding),
  );
const signFrame = (keyBlob: Uint8Array, data: Uint8Array) =>
  framed(Uint8Array.of(13), sshText(keyBlob), sshText(data), new Uint8Array(4));

/** The sign request of a login on the connection of `bindingOf(router)`. */
const login = (user = "admin", keyBlob = adminKey, session = 1) =>
  signFrame(
    keyBlob,
    userauth({
      sessionId: sessionIdOf(session),
      code: 50,
      user,
      service: "ssh-connection",
      method: HOST_BOUND,
      signed: 1,
      algorithm: "ssh-ed25519",
      keyBlob,
      hostKey: router.blob,
    }),
  );

let accept: ((raw: RawConnection) => ConnectionHandler) | undefined;
let targets: TargetSummary[];
let requests: Extract<NodeEvent, { type: "ssh.request" }>[];
let signEvents: Extract<NodeEvent, { type: "ssh.sign" }>[];
let broker: SshBroker;
let grants: GrantTable;
let signs: PendingSigns;
let agent: InstanceAgent;

/** A transport with no socket. Its stop does not tell the connections, as a pipe may not. */
const transport: AgentTransport = {
  listen: (handler) => {
    accept = handler;
    return Promise.resolve({ path: "fake", stop: () => Promise.resolve() });
  },
};

const agentOn = (instanceId: string, on = transport, loginWaitMs?: number) =>
  new InstanceAgent({
    ...(loginWaitMs === undefined ? {} : { loginWaitMs }),
    instanceId,
    transport: on,
    targets: () => targets,
    grants,
    connect: (pair) => broker.connect(pair),
    sign: (grantId, binding) => signs.forwarder(grantId, binding),
  });

const settle = () => Bun.sleep(1);

function client() {
  const answers: Uint8Array[] = [];
  const handler = defined(accept)({ write: (answer) => void answers.push(answer), end: () => {} });
  return {
    answers,
    send: async (...frames: Uint8Array[]) => {
      for (const one of frames) handler.data(one);
      await settle();
    },
    close: () => {
      handler.close?.();
    },
  };
}

/** A client that is bound to the router. The answer of the bind is not in `answers`. */
async function bound() {
  const made = client();
  await made.send(bind(bindingOf(router)));
  expect(made.answers.splice(0)).toEqual([successAnswer()]);
  return made;
}

/** The hub approves a request of a connection: the grant is in the table before the logins go on. */
async function approve(index = 0, grantId = "g1"): Promise<void> {
  const { requestId, instanceId, targetId } = requests[index];
  grants.add({ grantId, instanceId, targetId });
  broker.activateConnect(requestId);
  await settle();
}

async function hubSigns(index = 0): Promise<void> {
  signs.resolve(signEvents[index].signId, SIGNATURE);
  await settle();
}

async function hubSaysEnded(index = 0): Promise<void> {
  signs.reject(signEvents[index].signId, "grant is ended", "grant-ended");
  await settle();
}

beforeEach(async () => {
  const events = newNodeBus();
  requests = [];
  signEvents = [];
  onNodeEvent(events, (event) => {
    if (event.type === "ssh.request") requests.push(event);
    if (event.type === "ssh.sign") signEvents.push(event);
  });
  targets = [
    target("router", "admin", adminKey, router),
    target("router-backup", "backup", backupKey, router),
    target("nas", "root", nasKey, elsewhere),
    { id: "old", account: "admin", address: "192.168.1.9" },
  ];
  broker = new SshBroker({ events });
  grants = new GrantTable();
  signs = new PendingSigns(events);
  agent = agentOn("inst1");
  await agent.start();
});

describe("InstanceAgent: the binding and the list", () => {
  test("a bound connection gets the keys of the targets with that host key only", async () => {
    const ssh = await bound();
    await ssh.send(LIST);
    expect(ssh.answers).toEqual([
      identitiesAnswer([
        { blob: adminKey, comment: "claude-rc:router" },
        { blob: backupKey, comment: "claude-rc:router-backup" },
      ]),
    ]);
  });

  test("a connection with no binding, or to another host, gets an empty list and no signature", async () => {
    const plain = client();
    await plain.send(LIST, login());
    const other = client();
    await other.send(bind(bindingOf(ed25519HostKey())), LIST, login());

    expect(plain.answers).toEqual([identitiesAnswer([]), failureAnswer()]);
    expect(other.answers).toEqual([successAnswer(), identitiesAnswer([]), failureAnswer()]);
    expect(requests).toEqual([]);
  });

  const good = bindingOf(router);
  const refusals: [string, Uint8Array[], Uint8Array[]][] = [
    ["a bind for forwarding", [bind(good, 1)], [failureAnswer()]],
    ["a binding that the host key did not sign", [bind({ ...good, sessionId: sessionIdOf(2) })], [failureAnswer()]],
    ["a second bind", [bind(good), bind(good)], [successAnswer(), failureAnswer()]],
  ];

  for (const [name, frames, first] of refusals) {
    test(`${name} refuses the connection for good`, async () => {
      const ssh = client();
      await ssh.send(...frames, bind(good), LIST, login());
      expect(ssh.answers).toEqual([...first, failureAnswer(), identitiesAnswer([]), failureAnswer()]);
      expect([requests, signEvents]).toEqual([[], []]);
    });
  }

  test("a request that the agent does not know fails", async () => {
    const ssh = await bound();
    await ssh.send(framed(Uint8Array.of(17)));
    expect(ssh.answers).toEqual([failureAnswer()]);
  });

  test("a login that a real OpenSSH client made gets a signature", async () => {
    const { account, hostKey, keyBlob } = RECORDED;
    targets = [{ id: "real", account, address: "h", connect: { port: 22, publicBlob: keyBlob, hostKey } }];
    grants.add({ grantId: "g1", instanceId: "inst1", targetId: "real" });
    const ssh = client();
    await ssh.send(framed(RECORDED.bind), LIST, framed(RECORDED.sign));
    await hubSigns();
    expect(ssh.answers).toEqual([
      successAnswer(),
      identitiesAnswer([{ blob: keyBlob, comment: "claude-rc:real" }]),
      SIGNED,
    ]);
  });
});

describe("InstanceAgent: a login", () => {
  test("asks, waits for the owner and signs with the binding", async () => {
    const ssh = await bound();
    await ssh.send(login());
    expect(requests).toEqual([{ ...requests[0], instanceId: "inst1", targetId: "router", trigger: "connect" }]);
    expect([ssh.answers, signEvents]).toEqual([[], []]);

    await approve();
    expect(signEvents).toHaveLength(1);
    expect(signEvents[0]).toMatchObject({
      grantId: "g1",
      binding: { sessionId: Buffer.from(sessionIdOf(1)).toString("base64") },
    });
    await hubSigns();
    expect(ssh.answers).toEqual([SIGNED]);
  });

  test("the key picks the target when two targets are on one server", async () => {
    const ssh = await bound();
    await ssh.send(login("backup", backupKey));
    expect(requests.map(({ targetId }) => targetId)).toEqual(["router-backup"]);
    await approve();
    await hubSigns();
    expect(ssh.answers).toEqual([SIGNED]);
  });

  test("a login that the hub would refuse fails and asks nothing", async () => {
    const ssh = await bound();
    const file = signFrame(adminKey, bytes(sshText("not a login")));
    // Another account, another connection, the key of a target on another host, and no login at all.
    await ssh.send(login("root"), login("admin", adminKey, 2), login("root", nasKey), file);
    expect(ssh.answers).toEqual([failureAnswer(), failureAnswer(), failureAnswer(), failureAnswer()]);
    expect([requests, signEvents]).toEqual([[], []]);
  });

  test("two connections of one instance share one request", async () => {
    const clients = [await bound(), await bound()];
    for (const ssh of clients) await ssh.send(login());
    expect(requests).toHaveLength(1);
    await approve();
    await hubSigns(0);
    await hubSigns(1);
    expect(clients.map(({ answers }) => answers)).toEqual([[SIGNED], [SIGNED]]);
  });

  test("a grant of `claude-rc ssh request` is used with no new request", async () => {
    grants.add({ grantId: "explicit", instanceId: "inst1", targetId: "router" });
    const ssh = await bound();
    await ssh.send(login());
    expect([requests, signEvents.map(({ grantId }) => grantId)]).toEqual([[], ["explicit"]]);
    await hubSigns();
    expect(ssh.answers).toEqual([SIGNED]);
  });

  test("a login waits with a request of `claude-rc ssh request`", async () => {
    const explicit = broker.request({ instanceId: "inst1", targetId: "router" });
    const ssh = await bound();
    await ssh.send(login());
    expect(requests).toHaveLength(1);
    grants.add({ grantId: "explicit", instanceId: "inst1", targetId: "router" });
    broker.activate(requests[0].requestId, ACCESS);
    await explicit;
    await settle();
    await hubSigns();
    expect(ssh.answers).toEqual([SIGNED]);
  });

  test("the grant of another instance, a test and a maintenance are never used", async () => {
    for (const instanceId of ["inst2", "test", "maintenance"])
      grants.add({ grantId: `of-${instanceId}`, instanceId, targetId: "router" });
    const ssh = await bound();
    await ssh.send(login());
    expect([requests.length, signEvents.length]).toEqual([1, 0]);
  });

  test("a deny, an expiry and a refusal of the hub fail the login, and the connection stays", async () => {
    const ssh = await bound();
    await ssh.send(login());
    broker.reject(requests[0].requestId, "the grant ended: denied");
    await settle();
    await ssh.send(login());
    broker.failConnects("the node was reset");
    await settle();
    await ssh.send(login());
    await approve(2);
    signs.reject(signEvents[0].signId, "the login is for another account");
    await settle();

    expect(ssh.answers).toEqual([failureAnswer(), failureAnswer(), failureAnswer()]);
    // A refusal for another reason does not ask again and keeps the grant.
    expect(requests).toHaveLength(3);
    expect(grants.find("inst1", "router")).toBe("g1");
  });
});

describe("InstanceAgent: a grant that ended", () => {
  test("the agent drops the grant and asks once more", async () => {
    grants.add({ grantId: "stale", instanceId: "inst1", targetId: "router" });
    const ssh = await bound();
    await ssh.send(login());
    await hubSaysEnded(0);
    expect(grants.find("inst1", "router")).toBeUndefined();
    expect([ssh.answers.length, requests.length]).toEqual([0, 1]);
    await approve();
    await hubSigns(1);
    expect(ssh.answers).toEqual([SIGNED]);
  });

  test("a second end is a failure", async () => {
    grants.add({ grantId: "stale", instanceId: "inst1", targetId: "router" });
    const ssh = await bound();
    await ssh.send(login());
    await hubSaysEnded(0);
    await approve();
    await hubSaysEnded(1);
    expect(ssh.answers).toEqual([failureAnswer()]);
    expect([requests.length, signEvents.length]).toEqual([1, 2]);
    expect(grants.find("inst1", "router")).toBeUndefined();
  });

  test("a grant that ends between the approval and the login leads to one more request, never a loop", async () => {
    const ssh = await bound();
    await ssh.send(login());
    broker.activateConnect(requests[0].requestId);
    await settle();
    expect([ssh.answers.length, requests.length]).toEqual([0, 2]);
    broker.activateConnect(requests[1].requestId);
    await settle();
    expect(ssh.answers).toEqual([failureAnswer()]);
    expect([requests.length, signEvents.length]).toEqual([2, 0]);
  });
});

describe("InstanceAgent: a client that left", () => {
  test("a late approval signs nothing, and the request stays for the next login", async () => {
    const ssh = await bound();
    // The second login is in the queue behind the first.
    await ssh.send(login(), login());
    ssh.close();
    await settle();
    expect(broker.isWaiting(requests[0].requestId)).toBe(true);
    const next = await bound();
    await next.send(login());
    expect(requests).toHaveLength(1);
    await approve();
    expect(signEvents).toHaveLength(1);
    await hubSigns();
    expect(next.answers).toEqual([SIGNED]);
  });

  test("a client that leaves in the moment of the approval gets no signature", async () => {
    const ssh = await bound();
    await ssh.send(login());
    const approving = approve();
    ssh.close();
    await approving;
    expect(signEvents).toEqual([]);
  });

  test("a client that leaves while the hub signs does not ask again", async () => {
    grants.add({ grantId: "stale", instanceId: "inst1", targetId: "router" });
    const ssh = await bound();
    await ssh.send(login());
    ssh.close();
    await hubSaysEnded();
    expect(requests).toEqual([]);
  });

  test("a login gives up before the server would, and the next one waits with the same request", async () => {
    agent = agentOn("i1", transport, 200);
    await agent.start();
    const slow = await bound();
    await slow.send(login());
    await Bun.sleep(250);
    expect(slow.answers).toEqual([failureAnswer()]);
    const next = await bound();
    await next.send(login());
    await approve();
    expect(requests).toHaveLength(1);
    expect(signEvents).toHaveLength(1);
    await hubSigns();
    expect(next.answers).toEqual([SIGNED]);
  });

  test("a stop fails the logins that wait, and a late approval signs nothing", async () => {
    const ssh = await bound();
    await ssh.send(login());
    await agent.stop();
    await settle();
    expect(ssh.answers).toEqual([failureAnswer()]);
    await approve();
    expect(signEvents).toEqual([]);
  });

  test("over a Unix socket, a client that closes gets no signature later", async () => {
    const dir = await mkdtemp(join(tmpdir(), "instance-agent-"));
    const real = agentOn("inst1", new UnixAgentTransport({ path: join(dir, "agent.sock"), topDir: dir }));

    try {
      const path = await real.start();
      const socket = await Bun.connect({ unix: path, socket: { data: () => {} } });
      socket.write(bytes(bind(bindingOf(router)), login()));
      while (requests.length === 0) await settle();
      socket.end();
      await Bun.sleep(250);
      await approve();
      expect(signEvents).toEqual([]);
    } finally {
      await real.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
