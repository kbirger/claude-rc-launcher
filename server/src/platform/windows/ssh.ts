import { HostPlatform } from "../../shared/HostPlatform";
import { bunRunner } from "../../shared/runner";
import { SSH_SKILL, SshBroker, defaultRunAs, ensureSkill, withSync } from "../../ssh";
import type { AgentTransport, NodeSsh, NodeSshOptions, SkillUser, SshManagedRoutes, SshNodeOptions } from "../../ssh";
import { newPipeName, pipeTransport, currentUserSid } from "./pipe";
import { checkSshClientHere } from "./sshclient";
import type { SshClientCheck } from "./sshclient";
import { ensurePrivateFolder, removeStaleGrantFiles } from "./sshfiles";
import type { RunIcacls } from "./sshfiles";
import { WindowsGrantPlatform } from "./WindowsGrantPlatform";
import type { WinSshBridge } from "./WinSshBridge";
import { WinSshControl } from "./WinSshControl";

// The SSH parts of a Windows node. Only the Windows entry point (index.win.ts) reaches this file, so the Linux binaries
// do not contain it or the other files of platform/windows/.

export interface WindowsSshOptions extends NodeSshOptions {
  /** The top folder for SSH files. windowsDriver gives a folder in the data folder of the node. */
  dir: string;
  /** The link to the instances. The wiring fills it in. */
  bridge: WinSshBridge;
  /** The SSH client check. Default: the real check. */
  winClient?: () => Promise<SshClientCheck>;
  /** The SID of the service user. Default: read from `whoami`. */
  winSid?: () => string;
  /** Runs icacls. For tests. */
  winIcacls?: RunIcacls;
  /** The transport of the control pipe and of the agent pipe of a grant. For tests. */
  winTransports?: { control: () => AgentTransport; agent: (grantId: string) => AgentTransport };
  /** Whether the node may offer SSH requests at all. Default: true. */
  winEnabled?: boolean;
}

/** How long the result of the client check stays valid for the settings help and for a change of the setting. */
export const CLIENT_CACHE_MS = 30_000;

/**
 * The SSH wiring of a Windows node. The agent of a grant is a named pipe, the files have access lists, and the control
 * channel is one named pipe with a token for each instance (WinSshControl.ts). Every grant checks the client again.
 * With `winEnabled` false, the node has the managed target routes only, and SSH requests do not work.
 */
export function createWindowsSsh(options: WindowsSshOptions): NodeSsh {
  // The node is not root on Windows. So the sshd check answers `skipped`, and `defaultRunAs` without a user switch runs
  // a PowerShell script but refuses an `sh` script with 501.
  const sshManaged: SshManagedRoutes = {
    runAs: defaultRunAs(undefined),
    sshdReads: () => Promise.resolve("skipped"),
    hostKeyFile: HostPlatform.current().sshHostKeyFile,
  };

  if (options.winEnabled === false)
    return {
      sshManaged,
      sshUsable: () => Promise.resolve(false),
      instances: options.instances,
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      skillsSettled: () => Promise.resolve(),
      sshdSettled: () => Promise.resolve(),
    };

  const { bridge, events, dir } = options;
  const log =
    options.log ??
    ((line: string) => {
      console.error(line);
    });
  const check = options.winClient ?? (() => checkSshClientHere());
  let sidText: string | undefined;
  const sid = () => (sidText ??= (options.winSid ?? currentUserSid)());
  const broker = new SshBroker({ events });
  let cached: { at: number; result: SshClientCheck } | undefined;

  const reasonOf = (result: SshClientCheck) => (result.ok ? undefined : result.reason);

  const cachedCheck = async (): Promise<SshClientCheck> => {
    if (cached && Date.now() - cached.at < CLIENT_CACHE_MS) return cached.result;
    const result = await check();
    cached = { at: Date.now(), result };
    return result;
  };

  const transports = options.winTransports ?? {
    control: () => pipeTransport({ name: newPipeName("control"), sid: sid() }),
    agent: (_grantId: string) => pipeTransport({ name: newPipeName("agent"), sid: sid() }),
  };
  const control = new WinSshControl({
    transport: transports.control(),
    targets: () => broker.targets(),
    request: (input) => broker.request(input),
  });
  /** The instances that have a token, so that one that turns the setting off can be reported. */
  const withToken = new Set<string>();
  let pipe = "";

  /** Set only after the control pipe is open, so no instance gets an empty pipe name. */
  const issueEnv = (instanceId: string): Record<string, string> => {
    withToken.add(instanceId);
    return { CLAUDE_RC_SSH_CONTROL: pipe, CLAUDE_RC_SSH_TOKEN: control.register(instanceId) };
  };

  bridge.refusal = async () => {
    if (pipe === "") return "SSH requests are not ready on this node";
    return reasonOf(await cachedCheck());
  };

  const reconcile = async () => {
    const list = await options.instances.list();
    const wanted = new Set(list.filter((item) => item.settings?.sshRequests === true).map((item) => item.id));

    for (const id of [...withToken]) {
      if (wanted.has(id)) continue;
      withToken.delete(id);
      control.unregister(id);
      events.emit({ type: "ssh.instance-off", instanceId: id });
    }
  };

  let chain: Promise<void> = Promise.resolve();

  /**
   * The skill goes into the home of the service user, which is the user of every session. It is written only when the
   * client works, because the skill sends a session to a feature that needs it. A test must give its own deployer.
   */
  const deployWindowsSkill = async (): Promise<void> => {
    if (options.cfg.installSkill === false) return;
    if (options.deploySkill === undefined && process.env.NODE_ENV === "test") return;
    if (!(await cachedCheck()).ok) return;
    const deploy =
      options.deploySkill ??
      ((user: SkillUser) =>
        ensureSkill(user, {
          run: bunRunner,
          log,
          content: (options.skillContent ?? (() => SSH_SKILL))(),
        }));

    try {
      await deploy({ home: options.cfg.serviceHome, path: options.cfg.servicePath, name: options.cfg.serviceUser });
    } catch (error) {
      log(`ssh skill: cannot install: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const sync = (): Promise<void> => {
    chain = chain.then(async () => {
      try {
        await reconcile();
      } catch (error) {
        log(`ssh controls: cannot update: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    return chain;
  };

  const instances = withSync(options.instances, sync);

  const ssh: SshNodeOptions = {
    dir,
    events,
    broker,
    grantPlatform: new WindowsGrantPlatform(dir, {
      get sid() {
        return sid();
      },
      checkClient: async () => {
        const result = await check();
        cached = { at: Date.now(), result };
        return result.ok ? { ok: true, sshPath: result.sshPath } : { ok: false, reason: result.reason };
      },
      agentTransport: (grantId) => transports.agent(grantId),
      ...(options.winIcacls ? { runIcacls: options.winIcacls } : {}),
    }),
  };

  return {
    ssh,
    sshManaged,
    sshUsable: async () => pipe !== "" && (await cachedCheck()).ok,
    instances,
    skillsSettled: () => Promise.resolve(),
    sshdSettled: () => Promise.resolve(),
    async start() {
      try {
        await ensurePrivateFolder(dir, sid(), options.winIcacls);
        const removed = await removeStaleGrantFiles(dir);
        if (removed > 0) log(`ssh: removed ${removed} old grant files`);
        pipe = await control.start();
        bridge.env = issueEnv;
      } catch (error) {
        log(`ssh: cannot start on this node: ${error instanceof Error ? error.message : String(error)}`);
        bridge.env = undefined;
        return;
      }

      await sync();
      await deployWindowsSkill();
    },
    async stop() {
      await chain;
      await control.stop().catch(() => {});
    },
  };
}
