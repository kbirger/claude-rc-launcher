// The `ssh` child process of a maintenance grant. It runs on the machine of the maintenance node: the hub itself for the
// host `local`, else the node that the hub names. It runs one command of the provisioner script on the target, through
// the agent socket and the config file that the node wrote for the grant. No shell runs on this machine: the command is
// one argument. The child gets a clean environment, so no agent, no `SSH_AUTH_SOCK` and no other setting of the process
// reaches it. With `-F`, ssh reads no other config file (`~/.ssh/config` and `/etc/ssh/ssh_config` are skipped). The
// grant config pins the host key and names only the key of the grant.
// The child is killed (by its own handle, never by a name) after the timeout. At most 4096 bytes of each stream are kept.

/** What one `ssh` child process gave. */
export interface SshRun {
  code: number;
  stdout: string;
  stderr: string;
}

export type SshRunner = (config: string, targetId: string, command: string, timeoutMs: number) => Promise<SshRun>;

/** The instance id of a maintenance grant. A real instance id has 12 hex characters, so it never matches one. */
export const MAINTENANCE_INSTANCE = "maintenance";
/** The time of one run. Three runs fit in the one minute of a maintenance grant. */
export const RUN_TIMEOUT_MS = 15_000;
/** The bytes kept of stdout and of stderr. The rest is read and dropped, so that the child never blocks. */
export const MAX_OUTPUT = 4096;
/** The code of a run that the runner killed after the timeout, as `timeout(1)` gives. */
export const TIMEOUT_CODE = 124;
/** The time that the runner waits for the pipes after the child exited. A process that the child left can hold them. */
const PIPE_GRACE_MS = 500;
/** The stderr of a run that the runner could not start, or that it killed. A remote exit code 127 or 124 has other text. */
export const NOT_STARTED = "ssh: not found";
export const TIMED_OUT = "ssh: timed out";

/** The arguments after the program. Every option that the grant config sets is set here again: the command line wins. */
export function sshArgs(config: string, targetId: string, command: string): string[] {
  return [
    "-F",
    config,
    "-T",
    "-a",
    "-x",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "--",
    targetId,
    command,
  ];
}

/** Reads a stream to its end and keeps the first `MAX_OUTPUT` bytes. */
function capped(stream: ReadableStream<Uint8Array>): { done: Promise<void>; cancel(): void; text(): string } {
  const reader = stream.getReader();
  const kept: Uint8Array[] = [];
  let size = 0;

  const done = (async () => {
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) return;
        if (size >= MAX_OUTPUT) continue;
        const part = value.subarray(0, MAX_OUTPUT - size);
        kept.push(part);
        size += part.length;
      }
    } catch {
      // a cancelled or broken pipe: keep what was read
    }
  })();

  return {
    done,
    cancel: () => {
      reader.cancel().catch(() => {});
    },
    text: () => Buffer.concat(kept).toString("utf8"),
  };
}

/** A runner that spawns `ssh`. `path` is the search path for the program (tests give a folder with a fake one). */
export function createRunner(options: { path?: string } = {}): SshRunner {
  return async (config, targetId, command, timeoutMs) => {
    const program = Bun.which("ssh", options.path !== undefined ? { PATH: options.path } : {});
    if (!program) return { code: 127, stdout: "", stderr: NOT_STARTED };
    let child: Bun.Subprocess<"ignore", "pipe", "pipe">;

    try {
      child = Bun.spawn([program, ...sshArgs(config, targetId, command)], {
        env: { LC_ALL: "C" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch {
      return { code: 127, stdout: "", stderr: NOT_STARTED };
    }

    const out = capped(child.stdout);
    const err = capped(child.stderr);
    const run = { timedOut: false };
    // The kill reaches the ssh process only, by its own handle. That is enough: with this configuration ssh starts no
    // child (no ProxyCommand, no LocalCommand, no ControlMaster). A child that a crash leaves behind can never sign
    // again: the agent socket lives in this process and goes with it, and the grant store of the hub holds the key in
    // memory only.
    // Raw timer: a one-shot time limit of this ssh run, cleared when it ends. No poll, so no stop().
    const timer = setTimeout(() => {
      run.timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    try {
      const code = await child.exited;
      await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(PIPE_GRACE_MS)]);
      if (run.timedOut) return { code: TIMEOUT_CODE, stdout: out.text(), stderr: TIMED_OUT };
      return { code, stdout: out.text(), stderr: err.text() };
    } finally {
      clearTimeout(timer);
      out.cancel();
      err.cancel();
    }
  };
}
