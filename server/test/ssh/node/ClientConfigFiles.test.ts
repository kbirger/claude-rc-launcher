// These tests run the real `ssh -G`, which prints the options and opens no connection. Every file is below a folder that
// `mkdtemp` made: never the real ~/.ssh.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinuxAccountFiles } from "../../../src/platform/linux/LinuxAccountFiles";
import { publicKeyBlob } from "../../../src/ssh/agentproto";
import type { ConfigCheck } from "../../../src/ssh/node/clientconfig";
import { ClientConfigFiles } from "../../../src/ssh/node/ClientConfigFiles";
import type { ClientConfigOptions } from "../../../src/ssh/node/ClientConfigFiles";
import { checkConfig } from "../../../src/ssh/node/commands";
import type { TargetSummary } from "../../../src/ssh/node/SshBroker";

const BLOB = publicKeyBlob(new Uint8Array(32).fill(7));
const HOST_BLOB = Buffer.from(publicKeyBlob(new Uint8Array(32).fill(3))).toString("base64");
const HOST_KEY = `ssh-ed25519 ${HOST_BLOB}`;
const RSA_HOST_KEY = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQ==";
const SESSION_TEST = "test x$CLAUDE_RC_SSH_AGENT != x";
const AGENT = "/run/test/agent.sock";
const IS_ROOT = process.getuid?.() === 0;

let home: string;
let ssh: string;
let logs: string[];

type Overrides = Partial<Omit<TargetSummary, "connect">> & Partial<NonNullable<TargetSummary["connect"]>>;

function target({ id, account, address, ...connect }: Overrides = {}): TargetSummary {
  return {
    id: id ?? "router",
    account: account ?? "admin",
    address: address ?? "192.168.1.1",
    connect: { port: 22, publicBlob: BLOB, hostKey: HOST_KEY, ...connect },
  };
}

function files(options: Partial<Omit<ClientConfigOptions, "log">> = {}) {
  return new ClientConfigFiles({
    sshFolder: ssh,
    owner: "/var/lib/node",
    sessionTest: SESSION_TEST,
    check: checkConfig,
    files: new LinuxAccountFiles(),
    log: (line) => {
      logs.push(line);
    },
    ...options,
  });
}

const CONFIG = "config.claude-rc";
const read = (name: string) => readFile(join(ssh, name), "utf8");
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );
const includeLine = () => `Include ${join(ssh, CONFIG)}\n`;

/** The options that the real client takes from the config of the account, as `ssh` in a session or in a shell. */
async function resolved(destination: string, agent?: string): Promise<string[]> {
  const result = await checkConfig(join(ssh, "config"), destination, agent);
  expect(result.stderr).not.toContain("Bad");
  expect(result.code).toBe(0);
  return result.stdout.split("\n");
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "rc-client-config-"));
  ssh = join(home, ".ssh");
  logs = [];
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("apply", () => {
  test("makes the files with private modes, and ssh takes them only in a session", async () => {
    await files().apply([
      target(),
      target({ id: "nas", address: "nas.lan", account: "root", port: 2222, hostKey: RSA_HOST_KEY }),
      target({ id: "six", address: "fe80::1", account: "me@example.com" }),
    ]);
    expect(logs).toEqual([]);

    for (const destination of ["router", "ROUTER", "admin@192.168.1.1"]) {
      const lines = await resolved(destination, AGENT);
      expect(lines).toContain("hostname 192.168.1.1");
      expect(lines).toContain("user admin");
      expect(lines).toContain("identityagent $CLAUDE_RC_SSH_AGENT");
      expect(lines).toContain(`identityfile ${ssh}/claude-rc/router.pub`);
    }

    const nas = await resolved("root@nas.lan", AGENT);
    expect(nas).toContain("port 2222");
    expect(nas).toContain("hostkeyalgorithms rsa-sha2-512,rsa-sha2-256");
    expect(await resolved("me@example.com@fe80::1", AGENT)).toContain("hostname fe80::1");

    for (const lines of [
      await resolved("router"),
      await resolved("admin@192.168.1.1"),
      await resolved("root@192.168.1.1", AGENT),
      await resolved("elsewhere", AGENT),
    ])
      expect(lines.join("\n")).not.toContain("claude-rc");

    for (const name of [CONFIG, "config", "claude-rc/router.pub", "claude-rc/known_hosts"])
      expect((await stat(join(ssh, name))).mode & 0o777).toBe(0o600);
    expect((await stat(ssh)).mode & 0o777).toBe(0o700);
    expect((await stat(join(ssh, "claude-rc"))).mode & 0o777).toBe(0o700);
    expect((await readdir(join(ssh, "claude-rc"))).sort()).toEqual(["known_hosts", "nas.pub", "router.pub", "six.pub"]);
  });

  test("ssh-keygen finds the pinned key for each form of address", async () => {
    await files().apply([target({ address: "Nas.Lan", port: 2222 }), target({ id: "six", address: "fe80::1" })]);

    for (const host of ["[nas.lan]:2222", "fe80::1"]) {
      const found = Bun.spawnSync(["ssh-keygen", "-F", host, "-f", join(ssh, "claude-rc/known_hosts")]);
      expect(found.stdout.toString()).toContain(HOST_BLOB);
    }
  });

  test("logs the address block that is left out, once for the same list", async () => {
    const config = files();
    const list = [target({ account: "adm*" })];
    await config.apply(list);
    await config.apply(list);
    expect(logs).toHaveLength(1);
    expect(await resolved("router", AGENT)).toContain("user adm*");
  });

  test("an account with odd characters does not break the file", async () => {
    await files().apply([target({ account: "a#b=c;$(x)`{}~&" })]);
    expect(logs).toHaveLength(1);
    expect(await resolved("router", AGENT)).toContain("user a#b=c;$(x)`{}~&");
  });

  test("a new list replaces the blocks and deletes the key of a target that is gone, and no other file", async () => {
    const config = files();
    await config.apply([target(), target({ id: "nas", address: "10.0.0.2" })]);
    await writeFile(join(ssh, "claude-rc/mine.pub"), "ssh-ed25519 AAAA me\n");
    await config.apply([target({ id: "nas", address: "10.0.0.2" })]);
    expect((await readdir(join(ssh, "claude-rc"))).sort()).toEqual(["known_hosts", "mine.pub", "nas.pub"]);
    expect(await read(CONFIG)).not.toContain("router");
    expect(await read("config")).toBe(includeLine());
  });

  test("a new host key of the same type changes known_hosts only", async () => {
    const config = files();
    await config.apply([target()]);
    const before = await read(CONFIG);
    const other = `ssh-ed25519 ${Buffer.from(publicKeyBlob(new Uint8Array(32).fill(9))).toString("base64")}`;
    await config.apply([target({ hostKey: other })]);
    expect(await read(CONFIG)).toBe(before);
    expect(await read("claude-rc/known_hosts")).toBe(`192.168.1.1 ${other}\n`);
  });

  test("the same list runs no check, but puts a missing Include line back", async () => {
    let checks = 0;
    const config = files({
      check: (...input) => {
        checks += 1;
        return checkConfig(...input);
      },
    });
    await config.apply([target()]);
    const { ino } = await stat(join(ssh, CONFIG));
    checks = 0;
    await config.apply([target()]);
    expect(checks).toBe(0);
    await writeFile(join(ssh, "config"), "Host a\n");
    await config.apply([target()]);
    expect(await read("config")).toBe(`${includeLine()}Host a\n`);
    expect((await stat(join(ssh, CONFIG))).ino).toBe(ino);
  });

  test("a file that others can write is made again, because ssh refuses it", async () => {
    const config = files();
    await config.apply([target()]);
    await chmod(join(ssh, CONFIG), 0o666);
    await config.apply([target()]);
    expect((await stat(join(ssh, CONFIG))).mode & 0o777).toBe(0o600);
  });

  test("calls do not overlap, and the last list wins", async () => {
    const config = files();
    await Promise.all([
      config.apply([target({ id: "one" })]),
      config.apply([target({ id: "two" })]),
      config.apply([target({ id: "three" })]),
    ]);
    expect(matches(await read(CONFIG))).toEqual(["three"]);
    expect((await readdir(join(ssh, "claude-rc"))).sort()).toEqual(["known_hosts", "three.pub"]);
    expect(logs).toEqual([]);
  });
});

const matches = (text: string) => [...text.matchAll(/^Match originalhost (\S+) exec/gm)].map((found) => found[1]);

describe("a file that ssh does not take", () => {
  /** The state after a first good list, and proof that a failed second list changed nothing. */
  async function keepsOld(second: ClientConfigFiles, list: TargetSummary[]): Promise<void> {
    await files().apply([target()]);
    const old = await Promise.all([read(CONFIG), read("claude-rc/known_hosts"), readdir(join(ssh, "claude-rc"))]);
    await second.apply(list);
    expect(logs).toHaveLength(1);
    expect(await Promise.all([read(CONFIG), read("claude-rc/known_hosts"), readdir(join(ssh, "claude-rc"))])).toEqual(
      old,
    );
    expect(await resolved("router", AGENT)).toContain("hostname 192.168.1.1");
  }

  const NEW_LIST = [target(), target({ id: "nas", address: "10.0.0.2" })];

  test("quotes in the exec text keep the old file", async () => {
    await keepsOld(files({ sessionTest: String.raw`test \"$CLAUDE_RC_SSH_AGENT\" != x` }), NEW_LIST);
  });

  test("a test that never holds keeps the old file, as with a nologin shell", async () => {
    await keepsOld(files({ sessionTest: "false" }), NEW_LIST);
    expect(logs[0]).toContain("router");
  });

  test("a test that always holds keeps the old file", async () => {
    await keepsOld(files({ sessionTest: "true" }), NEW_LIST);
  });

  /** Changes the staged file before the real check: the only way to get a bad block from good targets. */
  const spoiled =
    (change: (text: string) => string): ConfigCheck =>
    async (file, destination, agent) => {
      await writeFile(file, change(await readFile(file, "utf8")));
      return checkConfig(file, destination, agent);
    };

  test("an error only in the last address block keeps the old file", async () => {
    // `ssh` replaces the token, and fails, only when the block applies.
    const check = spoiled((text) =>
      text.replace(/(Match originalhost 10\.0\.0\.2 user admin.*\n)/, "$1  HostName %z\n"),
    );
    const config = files({ check });
    await keepsOld(config, NEW_LIST);
    expect(logs[0]).toContain("admin@10.0.0.2");
    // The line has no random name in it, so the next try does not repeat it.
    await config.apply(NEW_LIST);
    expect(logs).toHaveLength(1);
  });

  test("braces around the variable keep the old file", async () => {
    // With no Match in front, the variable is read for every host.
    const check = spoiled((text) => `IdentityAgent \${CLAUDE_RC_SSH_AGENT}\n${text}`);
    await keepsOld(files({ check }), NEW_LIST);
  });

  test("no ssh program means no file", async () => {
    await files({ check: () => Promise.resolve({ code: 127, stdout: "", stderr: "not found" }) }).apply([target()]);
    expect(logs).toHaveLength(1);
    expect(await exists(join(ssh, CONFIG))).toBe(false);
    expect(await exists(join(ssh, "config"))).toBe(false);
  });

  test("a check that throws is one log line", async () => {
    await files({ check: () => Promise.reject(new Error("boom")) }).apply([target()]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("boom");
  });
});

describe("the Include line", () => {
  test.each(["Host a\n  User b\n", "Host a\r\n  User b", "# note\n\nUser zed", "\u00e9 # \n"])(
    "comes first and once, and the rest stays byte for byte: %j",
    async (text) => {
      await mkdir(ssh, { mode: 0o700 });
      // Latin-1 bytes: not valid UTF-8, so a decode and encode would change them.
      const bytes = Buffer.from(text.startsWith("\u00e9") ? `# ${text}` : text, "latin1");
      await writeFile(join(ssh, "config"), bytes, { mode: 0o644 });
      const config = files();
      await config.apply([target()]);
      await config.apply([target(), target({ id: "nas", address: "10.0.0.2" })]);
      expect(logs).toEqual([]);
      const after = await readFile(join(ssh, "config"));
      expect(after.equals(Buffer.concat([Buffer.from(includeLine()), bytes]))).toBe(true);
      expect((await stat(join(ssh, "config"))).mode & 0o777).toBe(0o644);
    },
  );

  test("an entry of the owner with the same name applies outside a session only", async () => {
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "config"), "Host router\n  HostName 10.9.9.9\n", { mode: 0o600 });
    await files().apply([target()]);
    expect(await resolved("router")).toContain("hostname 10.9.9.9");
    expect(await resolved("router", AGENT)).toContain("hostname 192.168.1.1");
  });

  test("a config of the owner that ssh does not take is left alone", async () => {
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "config"), "Nonsense yes\n", { mode: 0o600 });
    await files().apply([target()]);
    expect(await read("config")).toBe("Nonsense yes\n");
    expect(logs).toHaveLength(1);
  });

  test("a config that changes during the check is left alone", async () => {
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "config"), "User one\n", { mode: 0o600 });

    const check: ConfigCheck = async (file, destination, agent) => {
      const result = await checkConfig(file, destination, agent);
      await writeFile(join(ssh, "config"), "User changed\n");
      return result;
    };

    await files({ check }).apply([target()]);
    expect(await read("config")).toBe("User changed\n");
    expect(logs).toHaveLength(1);
  });
});

describe("files that are left alone", () => {
  test("~/.ssh/config as a link: the log has the line to add, until it is there", async () => {
    await mkdir(ssh, { mode: 0o700 });
    const dotfile = join(home, "dotfile");
    await writeFile(dotfile, "User zed\n");
    await symlink(dotfile, join(ssh, "config"));
    const config = files();
    await config.apply([target()]);
    expect(await readlink(join(ssh, "config"))).toBe(dotfile);
    expect(await readFile(dotfile, "utf8")).toBe("User zed\n");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(includeLine().trim());

    await writeFile(dotfile, `${includeLine()}User zed\n`);
    logs = [];
    await config.apply([target()]);
    expect(logs).toEqual([]);
  });

  test("~/.ssh/config with a second name or with write rights for others", async () => {
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "config"), "User zed\n", { mode: 0o600 });
    await link(join(ssh, "config"), join(home, "second"));
    await files().apply([target()]);
    await rm(join(home, "second"));
    await chmod(join(ssh, "config"), 0o666);
    await files().apply([target()]);
    expect(await read("config")).toBe("User zed\n");
    expect(logs).toHaveLength(2);
  });

  test("~/.ssh/config that only the main group of the account can write gets the line and keeps its mode", async () => {
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "config"), "User zed\n");
    await chmod(join(ssh, "config"), 0o664);
    await files().apply([target()]);
    expect(await read("config")).toBe(`${includeLine()}User zed\n`);
    expect((await stat(join(ssh, "config"))).mode & 0o777).toBe(0o664);
    expect(logs).toEqual([]);
  });

  test.skipIf(!IS_ROOT)("~/.ssh/config that another group can write stays as it is", async () => {
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "config"), "User zed\n");
    await chown(join(ssh, "config"), 0, 4242);
    await chmod(join(ssh, "config"), 0o664);
    await files().apply([target()]);
    expect(await read("config")).toBe("User zed\n");
    expect(logs).toHaveLength(1);
  });

  test.skipIf(!IS_ROOT)("~/.ssh/config, our file and ~/.ssh of another owner", async () => {
    await mkdir(ssh, { mode: 0o700 });
    await writeFile(join(ssh, "config"), "User zed\n", { mode: 0o600 });
    await chown(join(ssh, "config"), 4242, 4242);
    await files().apply([target()]);
    expect(await read("config")).toBe("User zed\n");
    expect(logs).toHaveLength(1);

    const before = await read(CONFIG);
    await chown(join(ssh, CONFIG), 4242, 4242);
    await files().apply([target({ id: "other" })]);
    expect(await read(CONFIG)).toBe(before);
    expect(logs).toHaveLength(2);

    await rm(ssh, { recursive: true });
    await mkdir(ssh, { mode: 0o700 });
    await chown(ssh, 4242, 4242);
    await files().apply([target()]);
    expect(await readdir(ssh)).toEqual([]);
    expect(logs).toHaveLength(3);
  });

  test("~/.ssh as a link, or with write rights for others", async () => {
    const elsewhere = join(home, "elsewhere");
    await mkdir(elsewhere, { mode: 0o700 });
    await symlink(elsewhere, ssh);
    await files().apply([target()]);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(logs).toHaveLength(1);

    await rm(ssh);
    await mkdir(ssh);
    await chmod(ssh, 0o777);
    await files().apply([target()]);
    expect(await readdir(ssh)).toEqual([]);
    expect(logs).toHaveLength(2);
  });

  test("our folder or our file as a link", async () => {
    await mkdir(ssh, { mode: 0o700 });
    const elsewhere = join(home, "elsewhere");
    await mkdir(elsewhere, { mode: 0o700 });
    await symlink(elsewhere, join(ssh, "claude-rc"));
    await files().apply([target()]);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(await readdir(ssh)).toEqual(["claude-rc"]);

    await rm(join(ssh, "claude-rc"));
    await symlink(join(elsewhere, "victim"), join(ssh, CONFIG));
    await files().apply([target()]);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(logs).toHaveLength(2);
  });

  test("where a file does not show its access, the first run of a process makes the file again, and only that run", async () => {
    await files().apply([target()]);
    const inode = async () => (await stat(join(ssh, CONFIG))).ino;
    const old = await inode();
    const blind = files({ files: Object.assign(new LinuxAccountFiles(), { showsAccess: false }) });
    // An open file keeps its inode in use, so the new file cannot get the same number.
    const held = await open(join(ssh, CONFIG));
    await blind.apply([target()]);
    const made = await inode();
    await held.close();
    expect(made).not.toBe(old);
    await blind.apply([target()]);
    expect(await inode()).toBe(made);
    expect(logs).toEqual([]);
  });

  test("links at the names of the key files are replaced and not followed", async () => {
    const config = files();
    await config.apply([target()]);
    const victim = join(home, "victim");
    await writeFile(victim, "secret\n");

    for (const name of ["claude-rc/router.pub", "claude-rc/known_hosts"]) {
      await rm(join(ssh, name));
      await symlink(victim, join(ssh, name));
    }

    await config.apply([target()]);
    expect(await readFile(victim, "utf8")).toBe("secret\n");
    expect((await lstat(join(ssh, "claude-rc/router.pub"))).isFile()).toBe(true);
    expect((await lstat(join(ssh, "claude-rc/known_hosts"))).isFile()).toBe(true);
  });

  test("the file of another node, and a file that no node wrote", async () => {
    await files({ owner: "/srv/checkout" }).apply([target()]);
    const theirs = await read(CONFIG);
    const second = files();
    await second.apply([target({ id: "mine" })]);
    await second.remove();
    expect(await read(CONFIG)).toBe(theirs);
    expect((await readdir(join(ssh, "claude-rc"))).sort()).toEqual(["known_hosts", "router.pub"]);
    expect(logs).toHaveLength(1);

    await writeFile(join(ssh, CONFIG), "Host mine\n");
    await files().apply([target()]);
    expect(await read(CONFIG)).toBe("Host mine\n");
  });

  test.each(["a b", 'a"b', "a$HOME", "a%h", "a*"])("a home named %s gives no files and one log line", async (name) => {
    const folder = join(home, name);
    await mkdir(folder);
    await files({ sshFolder: join(folder, ".ssh") }).apply([target()]);
    expect(await readdir(folder)).toEqual([]);
    expect(logs).toHaveLength(1);
  });
});

describe("remove", () => {
  test("deletes our files only, and the Include line that stays does nothing", async () => {
    const config = files();
    await config.apply([target()]);
    await writeFile(join(ssh, "id_ed25519"), "key");
    await writeFile(join(ssh, "claude-rc/notes"), "mine");
    await config.remove();
    expect((await readdir(ssh)).sort()).toEqual(["claude-rc", "config", "id_ed25519"]);
    expect(await readdir(join(ssh, "claude-rc"))).toEqual(["notes"]);
    expect((await resolved("router", AGENT)).join("\n")).not.toContain("claude-rc");
    expect(logs).toEqual([]);
  });

  test("a list without `connect` removes the files and the empty folder", async () => {
    const config = files();
    await config.apply([target()]);
    await config.apply([{ id: "router", account: "admin", address: "192.168.1.1" }]);
    expect(await readdir(ssh)).toEqual(["config"]);
  });

  test("does nothing and logs nothing when there are no files", async () => {
    await files().remove();
    expect(await exists(ssh)).toBe(false);
    await mkdir(join(home, "real"));
    await rename(join(home, "real"), ssh);
    await files().apply([]);
    expect(await readdir(ssh)).toEqual([]);
    expect(logs).toEqual([]);
  });
});
