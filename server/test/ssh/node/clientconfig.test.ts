import { describe, expect, test } from "bun:test";
import { publicKeyBlob } from "../../../src/ssh/agentproto";
import {
  clientConfig,
  hasInclude,
  isSafeFolder,
  knownHosts,
  probeProblem,
  publicKeys,
} from "../../../src/ssh/node/clientconfig";
import type { TargetSummary } from "../../../src/ssh/node/SshBroker";

const BLOB = publicKeyBlob(new Uint8Array(32).fill(7));
const HOST_KEY = `ssh-ed25519 ${Buffer.from(publicKeyBlob(new Uint8Array(32).fill(3))).toString("base64")}`;
const RSA_HOST_KEY = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQ==";
const SESSION_TEST = "test x$CLAUDE_RC_SSH_AGENT != x";

type Overrides = Partial<Omit<TargetSummary, "connect">> & Partial<NonNullable<TargetSummary["connect"]>>;

function target({ id, account, address, ...connect }: Overrides = {}): TargetSummary {
  return {
    id: id ?? "router",
    account: account ?? "admin",
    address: address ?? "192.168.1.1",
    connect: { port: 22, publicBlob: BLOB, hostKey: HOST_KEY, ...connect },
  };
}

const configOf = (...targets: TargetSummary[]) =>
  clientConfig({ targets, folder: "/home/dev/.ssh/claude-rc", owner: "/var/lib/node", sessionTest: SESSION_TEST });
const matchLines = (text: string) => text.split("\n").filter((line) => line.startsWith("Match "));

describe("clientConfig", () => {
  test("a target gets a block for its name and one for its account and address", () => {
    const options = `  HostName 192.168.1.1
  Port 22
  User admin
  IdentityAgent $CLAUDE_RC_SSH_AGENT
  IdentityFile /home/dev/.ssh/claude-rc/router.pub
  IdentitiesOnly yes
  HostKeyAlgorithms ssh-ed25519
  UserKnownHostsFile /home/dev/.ssh/claude-rc/known_hosts
  GlobalKnownHostsFile /dev/null
  StrictHostKeyChecking yes
  PasswordAuthentication no
  KbdInteractiveAuthentication no
  ControlMaster no
  ControlPath none
`;
    expect(configOf(target())).toMatchObject({
      text: `# managed by claude-rc-launcher, node "/var/lib/node". Changes to this file are not kept.

Match originalhost router exec "test x$CLAUDE_RC_SSH_AGENT != x"
${options}
Match originalhost 192.168.1.1 user admin exec "test x$CLAUDE_RC_SSH_AGENT != x"
${options}`,
      skipped: [],
    });
  });

  test("an RSA host key gets the SHA-2 algorithms, and the port is the port of the target", () => {
    const { text } = configOf(target({ hostKey: RSA_HOST_KEY, port: 2222 }));
    expect(text).toContain("  HostKeyAlgorithms rsa-sha2-512,rsa-sha2-256\n");
    expect(text).toContain("  Port 2222\n");
  });

  test("a target without `connect` gets nothing", () => {
    const { text, skipped } = configOf({ id: "old", account: "root", address: "10.0.0.1" });
    expect(matchLines(text)).toEqual([]);
    expect(skipped).toEqual([]);
  });

  test("two targets with one account and address get no address block, whatever the case of the host name", () => {
    const { text, skipped } = configOf(
      target({ id: "one", address: "Web.lan" }),
      target({ id: "two", address: "web.LAN", port: 2222 }),
      target({ id: "three", address: "web.lan", account: "root" }),
    );
    expect(matchLines(text).map((line) => line.split(" exec ")[0])).toEqual([
      "Match originalhost one",
      "Match originalhost two",
      "Match originalhost three",
      "Match originalhost web.lan user root",
    ]);
    expect(skipped).toHaveLength(2);
    expect(skipped[0]).toContain("one");
    expect(skipped[1]).toContain("two");
  });

  test.each(["adm*", "adm?n", "a!b", "a(b", "svc$"])("the account %s gets no address block", (account) => {
    const { text, skipped } = configOf(target({ account }));
    expect(matchLines(text)).toHaveLength(1);
    expect(text).toContain(`  User ${account}\n`);
    expect(skipped).toHaveLength(1);
  });

  test("an address that is the name of another target gets no address block", () => {
    const { text, skipped } = configOf(target({ id: "web" }), target({ id: "other", address: "WEB", account: "root" }));
    expect(text).not.toContain("originalhost WEB");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain("other");
  });

  test("a target whose address is its own name needs one block only", () => {
    const { text, skipped } = configOf(target({ address: "router" }));
    expect(matchLines(text)).toHaveLength(1);
    expect(skipped).toEqual([]);
  });

  const bad: [string, Overrides][] = [
    ["an id with a pattern", { id: "web*" }],
    ["an id with a line break", { id: "web\nHost" }],
    ["an address with a line break", { address: "10.0.0.1\nProxyCommand x" }],
    ["an address with a pattern", { address: "10.0.0.*" }],
    ["an address that is an option", { address: "-oProxyCommand=x" }],
    ["an account with a space", { account: "a b" }],
    ["an account with a quote", { account: 'a"b' }],
    ["an account with a NUL", { account: "a\0b" }],
    ["an account with a control character", { account: "a\u007fb" }],
    ["an account with a comma", { account: "a,b" }],
    ["an account with a token", { account: "a%d" }],
    ["an account with a variable", { account: "a${HOME}" }],
    ["port 0", { port: 0 }],
    ["a port with a fraction", { port: 1.5 }],
    ["a host key of an unknown type", { hostKey: "ssh-foo AAAA" }],
    ["a host key with a second line", { hostKey: `${HOST_KEY}\n* ${HOST_KEY}` }],
    ["a public key of another type", { publicBlob: new Uint8Array([0, 0, 0, 1, 65]) }],
    ["an empty public key", { publicBlob: new Uint8Array(0) }],
  ];

  test.each(bad)("%s leaves out that target and no other", (_name, overrides) => {
    const targets = [target({ ...overrides, id: overrides.id ?? "bad" }), target()];
    const { text, skipped } = configOf(...targets);
    expect(text).toBe(configOf(target()).text);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).not.toMatch(/\p{Cc}/u);
    expect(knownHosts(targets)).toBe(`192.168.1.1 ${HOST_KEY}\n`);
    expect([...publicKeys(targets).keys()]).toEqual(["router"]);
  });

  test("a second target with the same id is left out", () => {
    const { text, skipped } = configOf(target(), target({ address: "10.0.0.9" }));
    expect(text).toBe(configOf(target()).text);
    expect(skipped).toHaveLength(1);
  });
});

describe("the other files", () => {
  test("known_hosts has one line for each address and port", () => {
    expect(
      knownHosts([
        target(),
        target({ id: "same", account: "root" }),
        target({ id: "port", port: 2222 }),
        target({ id: "six", address: "fe80::1", hostKey: RSA_HOST_KEY }),
      ]),
    ).toBe(`192.168.1.1 ${HOST_KEY}\n[192.168.1.1]:2222 ${HOST_KEY}\nfe80::1 ${RSA_HOST_KEY}\n`);
  });

  test("a public key line ends with the id of the target", () => {
    expect(publicKeys([target()]).get("router")).toBe(
      `ssh-ed25519 ${Buffer.from(BLOB).toString("base64")} claude-rc:router\n`,
    );
  });
});

describe("isSafeFolder", () => {
  test.each(["C:/Users/dev/.ssh", "/home/dev/.ssh", "/home/jörg/.ssh", "/home/a@b.c/.ssh"])("%s is safe", (folder) => {
    expect(isSafeFolder(folder)).toBe(true);
  });
  test.each([
    "/home/a b/.ssh",
    '/home/a"b/.ssh',
    "/home/a'b",
    "/home/$x",
    "/home/%h",
    "/home/a*",
    "/a\nb",
    "C:/Users/a b/.ssh",
    "C:relative",
    "/a\\b",
    "x",
  ])("%j is not safe", (folder) => {
    expect(isSafeFolder(folder)).toBe(false);
  });
});

describe("hasInclude", () => {
  const PATHS = ["/h/.ssh/config.claude-rc", "~/.ssh/config.claude-rc"];
  const cases: [string, boolean][] = [
    ["Include /h/.ssh/config.claude-rc\n", true],
    ["include = ~/.ssh/config.claude-rc", true],
    ['# mine\n\n  Include "/h/.ssh/config.claude-rc"\r\nHost a\n', true],
    ["Include ~/.orbstack/config\nInclude other /h/.ssh/config.claude-rc\n", true],
    ["Host a\n  Include /h/.ssh/config.claude-rc\n", false],
    ["User x\nInclude /h/.ssh/config.claude-rc\n", false],
    ["#Include /h/.ssh/config.claude-rc\n", false],
    ["Include /h/.ssh/config.claude-rc.old\n", false],
    ["", false],
  ];
  test.each(cases)("%j gives %p", (text, expected) => {
    expect(hasInclude(text, PATHS)).toBe(expected);
  });
});

describe("probeProblem", () => {
  const socket = "/run/check.sock";
  const [probe] = configOf(target({ address: "Web.Lan" })).probes;
  const output = (agent: string, host = "web.lan") =>
    `user admin\nhostname ${host}\nport 22\nidentityagent ${agent}\nidentityfile /home/dev/.ssh/claude-rc/router.pub\nuserknownhostsfile /home/dev/.ssh/claude-rc/known_hosts\n`;
  const result = (stdout: string, code = 0) => ({ code, stdout, stderr: "bad line\nsecond" });

  test("takes the variable as it is and with its value", () => {
    expect(probeProblem(result(output("$CLAUDE_RC_SSH_AGENT")), probe, socket)).toBeUndefined();
    expect(probeProblem(result(output(socket)), probe, socket)).toBeUndefined();
  });

  test("names the value that is wrong or missing", () => {
    expect(probeProblem(result(output(socket, "other")), probe, socket)).toContain("hostname");
    expect(probeProblem(result("user admin\nhostname web.lan\n"), probe, socket)).toContain("port");
    expect(probeProblem(result(output("/other.sock")), probe, socket)).toContain("identityagent");
  });

  test("a failed ssh is a problem, and so is our agent where no block may apply", () => {
    expect(probeProblem(result(output(socket), 255), probe, socket)).toContain("bad line second");
    expect(probeProblem(result("hostname x\n"), { destination: "x" }, undefined)).toBeUndefined();
    expect(probeProblem(result(output("$CLAUDE_RC_SSH_AGENT")), { destination: "x" }, undefined)).toContain("x");
  });
});
