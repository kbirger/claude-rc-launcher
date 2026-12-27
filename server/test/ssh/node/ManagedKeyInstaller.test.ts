import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsPolicyFor } from "../../../src/instances";
import { HttpError } from "../../../src/shared/HttpError";
import { KeyedQueue } from "../../../src/shared/KeyedQueue";
import {
  DEAUTHORIZE_TIMEOUT_MS,
  ManagedKeyError,
  ManagedKeyInstaller,
} from "../../../src/ssh/node/ManagedKeyInstaller";
import type { RunAs, SshdReads } from "../../../src/ssh/node/ManagedKeyInstaller";
import { SshdDropinError } from "../../../src/ssh/node/SshdDropin";
import { ADMIN_REFUSED } from "../../../src/ssh/provision";
import type { Script } from "../../../src/ssh/provision";

const LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH claude-rc:web1";
const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH";

async function refusal(work: Promise<unknown> | undefined): Promise<Error> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }

  throw new Error("the work was not refused");
}

/** The run-as policy of a node with this `allowed_run_as`, for a person with the list `person` (missing: no list). */
const ceiling = (allowedRunAs: "any" | string[], person?: string[]) =>
  runAsPolicyFor({ allowedRunAs, serviceUser: "svc" }, () => (person ? { runAs: person } : undefined));

/** Lets the queued work start. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A promise and the function that settles it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};

  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("ManagedKeyInstaller", () => {
  let dir: string;
  let calls: { account: string; script: Script; timeoutMs: number | undefined }[];
  let answer: { code: number; stderr: string; stdout?: string };
  let reads: [string, string][];
  let readsAnswer: () => Promise<"passed" | "skipped" | "missing" | "match-block">;

  const runAs: RunAs = (account, script, timeoutMs) => {
    calls.push({ account, script, timeoutMs });
    return Promise.resolve(answer);
  };

  const sshdReads: SshdReads = (account, keyFile) => {
    reads.push([account, keyFile]);
    return readsAnswer();
  };

  const installer = (hostKeyFile = join(dir, "host.pub")) =>
    new ManagedKeyInstaller({ queue: new KeyedQueue(), runAs, accounts: ceiling("any"), hostKeyFile, sshdReads });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "managedkeys-"));
    calls = [];
    reads = [];
    readsAnswer = () => Promise.resolve("passed");
    answer = { code: 0, stderr: "", stdout: "removed\n" };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("authorize runs the provision script as the account with the default time limit", async () => {
    await installer().authorize({ account: "alice", systemType: "linux", line: LINE });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.account).toBe("alice");
    expect(calls[0]?.script.shell).toBe("sh");
    expect(calls[0]?.timeoutMs).toBeUndefined();
  });

  test("a script that fails for an unknown profile is a 400 with the stderr text", async () => {
    answer = { code: 1, stderr: "  no profile for account bob \n" };
    const error = await installer()
      .authorize({ account: "bob", systemType: "windows", line: LINE })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ManagedKeyError);
    expect((error as ManagedKeyError).status).toBe(400);
    expect((error as ManagedKeyError).message).toBe("no profile for account bob");
  });

  test("any other failure is a 500 with the stderr text, or the exit code when stderr is empty", async () => {
    answer = { code: 2, stderr: "disk full\n" };
    expect(await refusal(installer().authorize({ account: "alice", systemType: "linux", line: LINE }))).toMatchObject({
      status: 500,
      message: "disk full",
    });

    answer = { code: 3, stderr: "  " };
    expect(await refusal(installer().authorize({ account: "alice", systemType: "linux", line: LINE }))).toMatchObject({
      status: 500,
      message: "the script exited with code 3",
    });
  });

  describe("with a run-as policy", () => {
    const limited = (allowed: string[], person?: string[]) =>
      new ManagedKeyInstaller({
        queue: new KeyedQueue(),
        runAs,
        accounts: ceiling(allowed, person),
        hostKeyFile: join(dir, "host.pub"),
        sshdReads,
      });

    test("an account outside the ceiling or the list of the person gets no key line", async () => {
      const root = { account: "root", systemType: "linux", line: LINE, keyFile: "authorized_keys.claude-rc" } as const;
      expect(await refusal(limited(["alice"]).authorize(root))).toMatchObject({
        status: 403,
        message: "run-as not allowed on this node",
      });
      expect(await refusal(limited(["alice", "root"], ["alice"]).authorize(root))).toMatchObject({
        status: 403,
        message: "run-as not allowed for this person",
      });
      expect([calls, reads]).toEqual([[], []]);
    });

    test("an account on both lists gets its key line", async () => {
      await limited(["alice"], ["alice"]).authorize({ account: "alice", systemType: "linux", line: LINE });
      expect(calls.map((call) => call.account)).toEqual(["alice"]);
    });

    test("a removal works for an account that left the ceiling", async () => {
      const input = { account: "root", systemType: "linux", key: KEY, id: "web1" } as const;
      expect(await limited(["alice"]).deauthorize(input)).toBe("removed");
    });

    test("on Windows, the plain name does not cover the rights of an administrator", async () => {
      const input = { account: "alice", systemType: "windows", line: LINE } as const;

      for (const [allowed, refusesAdmin] of [
        [["alice"], true],
        [["alice", "alice (admin)"], false],
        [["alice (admin)"], false],
      ] as const) {
        calls = [];
        await limited([...allowed]).authorize(input);
        expect(calls[0]?.script.script.includes(ADMIN_REFUSED)).toBe(refusesAdmin);
      }

      expect(await refusal(limited(["bob", "bob (admin)"]).authorize(input))).toMatchObject({ status: 403 });
    });

    test("the refusal of the Windows script is a 403", async () => {
      answer = { code: 1, stderr: `the account ${ADMIN_REFUSED}\n` };
      const work = limited(["alice"]).authorize({ account: "alice", systemType: "windows", line: LINE });
      expect(await refusal(work)).toMatchObject({ status: 403, message: `the account ${ADMIN_REFUSED}` });
    });
  });

  test("deauthorize uses its own time limit and returns the result of the script", async () => {
    answer = { code: 0, stderr: "", stdout: " not-found\n" };
    const result = await installer().deauthorize({ account: "alice", systemType: "linux", key: KEY, id: "web1" });

    expect(result).toBe("not-found");
    expect(calls[0]?.timeoutMs).toBe(DEAUTHORIZE_TIMEOUT_MS);
  });

  test("deauthorize without a known result is a 500", async () => {
    answer = { code: 0, stderr: "" };
    expect(
      await refusal(installer().deauthorize({ account: "alice", systemType: "linux", key: KEY, id: "web1" })),
    ).toMatchObject({ status: 500, message: "the script gave no result" });
  });

  test("scripts of one account wait for each other", async () => {
    const held = gate();
    const order: string[] = [];

    const slow: RunAs = async (account, script) => {
      order.push(`${account} ${script.shell} start`);
      if (order.length === 1) await held.promise;
      order.push(`${account} end`);
      return { code: 0, stderr: "", stdout: "removed" };
    };

    const queued = new ManagedKeyInstaller({
      queue: new KeyedQueue(),
      accounts: ceiling("any"),
      runAs: slow,
      hostKeyFile: join(dir, "host.pub"),
      sshdReads,
    });

    const first = queued.authorize({ account: "alice", systemType: "linux", line: LINE });
    const second = queued.deauthorize({ account: "alice", systemType: "linux", key: KEY, id: "web1" });
    await settle();
    expect(order).toEqual(["alice sh start"]);

    held.open();
    await Promise.all([first, second]);
    expect(order).toEqual(["alice sh start", "alice end", "alice sh start", "alice end"]);
  });

  test("authorize checks that sshd reads a key file other than authorized_keys", async () => {
    const result = await installer().authorize({
      account: "alice",
      systemType: "linux",
      line: LINE,
      keyFile: "authorized_keys.claude-rc",
    });

    expect(reads).toEqual([["alice", "authorized_keys.claude-rc"]]);
    expect(result).toBe("passed");
    expect(calls).toHaveLength(1);
  });

  test("authorize fails with a 400 that names sudo claude-rc node sshd install when sshd does not read the file", async () => {
    readsAnswer = () => Promise.resolve("missing");
    const error = await refusal(
      installer().authorize({
        account: "alice",
        systemType: "linux",
        line: LINE,
        keyFile: "authorized_keys.claude-rc",
      }),
    );

    expect(error).toBeInstanceOf(ManagedKeyError);
    expect(error).toMatchObject({
      status: 400,
      message:
        "sshd does not read ~/.ssh/authorized_keys.claude-rc for alice. Run on this machine: sudo claude-rc node sshd install",
    });
    expect(calls).toHaveLength(0);
  });

  test("for another key file than the managed one, the 400 says to add it to the list of sshd", async () => {
    readsAnswer = () => Promise.resolve("missing");
    const error = await refusal(
      installer().authorize({ account: "alice", systemType: "linux", line: LINE, keyFile: "authorized_keys.mine" }),
    );

    expect(error).toMatchObject({
      status: 400,
      message:
        "~/.ssh/authorized_keys.mine is not in the AuthorizedKeysFile list of sshd for alice. The owner must add .ssh/authorized_keys.mine to that list on this machine.",
    });
    expect(error.message).not.toContain("claude-rc node sshd install");
    expect(calls).toHaveLength(0);
  });

  test("authorize skips the check for authorized_keys and for no key file", async () => {
    const first = await installer().authorize({
      account: "alice",
      systemType: "linux",
      line: LINE,
      keyFile: "authorized_keys",
    });
    const second = await installer().authorize({ account: "alice", systemType: "linux", line: LINE });

    expect([first, second]).toEqual(["not-needed", "not-needed"]);
    expect(reads).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  test("authorize skips the check for a synology target, which keeps its own rules", async () => {
    const result = await installer().authorize({
      account: "alice",
      systemType: "synology",
      line: LINE,
      keyFile: "authorized_keys2",
    });

    expect(result).toBe("not-needed");
    expect(reads).toEqual([]);
  });

  test("authorize answers skipped on a node that is not root", async () => {
    readsAnswer = () => Promise.resolve("skipped");
    const result = await installer().authorize({
      account: "alice",
      systemType: "linux",
      line: LINE,
      keyFile: "authorized_keys.claude-rc",
    });

    expect(result).toBe("skipped");
    expect(calls).toHaveLength(1);
  });

  test("an sshd failure during the check is a 500 with its text", async () => {
    readsAnswer = () => Promise.reject(new SshdDropinError("sshd-failed", "sshd -T failed: bad config line 3"));
    const error = await refusal(
      installer().authorize({
        account: "alice",
        systemType: "linux",
        line: LINE,
        keyFile: "authorized_keys.claude-rc",
      }),
    );

    expect(error).toBeInstanceOf(ManagedKeyError);
    expect(error).toMatchObject({ status: 500 });
    expect(error.message).toContain("sshd -T failed: bad config line 3");
    expect(calls).toHaveLength(0);
  });

  test("a Match block with another list gives a 400 that names the Match block, not the install command", async () => {
    readsAnswer = () => Promise.resolve("match-block");
    const error = await refusal(
      installer().authorize({
        account: "alice",
        systemType: "linux",
        line: LINE,
        keyFile: "authorized_keys.claude-rc",
      }),
    );

    expect(error).toMatchObject({
      status: 400,
      message:
        "A Match block in the sshd configuration sets another AuthorizedKeysFile list for alice. The owner must add .ssh/authorized_keys.claude-rc to the list of that Match block on this machine.",
    });
    expect(error.message).not.toContain("claude-rc node sshd install");
    expect(calls).toHaveLength(0);
  });

  test("a failed check says that the key line was not written, not the install words", async () => {
    readsAnswer = () =>
      Promise.reject(new SshdDropinError("no-sshd", "sshd is not installed on this machine. Nothing was changed."));
    const error = await refusal(
      installer().authorize({
        account: "alice",
        systemType: "linux",
        line: LINE,
        keyFile: "authorized_keys.claude-rc",
      }),
    );

    expect(error).toMatchObject({
      status: 500,
      message:
        "cannot check that sshd reads ~/.ssh/authorized_keys.claude-rc: sshd is not installed on this machine. The key line was not written.",
    });
    expect(calls).toHaveLength(0);
  });

  test("an account that sshd -C cannot take is a 400 and runs nothing", async () => {
    readsAnswer = () => Promise.reject(new SshdDropinError("bad-account", "the account cannot go into sshd -C"));
    const error = await refusal(
      installer().authorize({
        account: "alice",
        systemType: "linux",
        line: LINE,
        keyFile: "authorized_keys.claude-rc",
      }),
    );

    expect(error).toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  test("an HTTP error of the check, like an unknown account, keeps its status", async () => {
    readsAnswer = () => Promise.reject(new HttpError(400, "unknown user"));
    const error = await refusal(
      installer().authorize({ account: "bob", systemType: "linux", line: LINE, keyFile: "authorized_keys.claude-rc" }),
    );

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  test("the check waits in the queue of the account", async () => {
    const held = gate();
    const order: string[] = [];

    const slow: RunAs = async () => {
      order.push("script start");
      await held.promise;
      order.push("script end");
      return { code: 0, stderr: "", stdout: "removed" };
    };

    const checking: SshdReads = () => {
      order.push("check");
      return Promise.resolve("passed");
    };

    const queued = new ManagedKeyInstaller({
      queue: new KeyedQueue(),
      accounts: ceiling("any"),
      runAs: slow,
      hostKeyFile: join(dir, "host.pub"),
      sshdReads: checking,
    });
    const first = queued.deauthorize({ account: "alice", systemType: "linux", key: KEY, id: "web1" });
    const second = queued.authorize({
      account: "alice",
      systemType: "linux",
      line: LINE,
      keyFile: "authorized_keys.claude-rc",
    });
    await settle();
    expect(order).toEqual(["script start"]);

    held.open();
    await Promise.all([first, second]);
    expect(order).toEqual(["script start", "script end", "check", "script start", "script end"]);
  });

  test("hostKey gives the first line without its comment", async () => {
    await writeFile(join(dir, "host.pub"), `ssh-ed25519 ${KEY} root@node\nssh-rsa AAAA\n`);
    expect(await installer().hostKey()).toBe(`ssh-ed25519 ${KEY}`);
  });

  test("hostKey is a 404 for a missing file and for a key that is not Ed25519", async () => {
    expect(await refusal(installer(join(dir, "missing.pub")).hostKey())).toMatchObject({
      status: 404,
      message: "sshd has no ed25519 host key",
    });

    await writeFile(join(dir, "host.pub"), "ssh-rsa AAAA root@node\n");
    expect(await refusal(installer().hostKey())).toMatchObject({
      status: 404,
      message: "sshd has no ed25519 host key",
    });
  });
});
