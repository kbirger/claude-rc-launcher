import { describe, expect, test } from "bun:test";
import { ElevateError } from "../../../src/sudo";
import { ElevatePreflight, parseSudoVersion, readsSudoersDir } from "../../../src/sudo/node/ElevatePreflight";
import { FakeElevate, text } from "./fakeelevate";

const accounts = { users: ["alice"], runAs: ["root"] };
const NO_INCLUDE = "Defaults env_reset\nroot ALL=(ALL:ALL) ALL\n";

function noInclude(machine: FakeElevate, body = NO_INCLUDE): void {
  machine.local.set("/etc/sudoers", new TextEncoder().encode(body));
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ElevateError);
    return (error as Error).message;
  }

  throw new Error("expected an ElevateError");
}

const ui = (answer = "n") => {
  const out: string[] = [];
  const asked: string[] = [];
  return {
    out,
    asked,
    ui: {
      out: (line: string) => out.push(line),
      ask: (question: string) => {
        asked.push(question);
        return Promise.resolve(answer);
      },
    },
  };
};

describe("parseSudoVersion", () => {
  test("reads the version of `sudo -V`", () => {
    expect(parseSudoVersion("Sudo version 1.9.15p5\nSudoers policy plugin")).toEqual([1, 9, 15]);
    expect(parseSudoVersion("Sudo version 1.8.31")).toEqual([1, 8, 31]);
    expect(parseSudoVersion("doas 6.8")).toBeUndefined();
  });
});

describe("readsSudoersDir", () => {
  test("an active include of /etc/sudoers.d counts, a comment does not", () => {
    expect(readsSudoersDir("@includedir /etc/sudoers.d\n")).toBe(true);
    expect(readsSudoersDir("#includedir /etc/sudoers.d\n")).toBe(true);
    expect(readsSudoersDir("  @includedir   /etc/sudoers.d/  \n")).toBe(true);
    expect(readsSudoersDir("# includedir /etc/sudoers.d\n")).toBe(false);
    expect(readsSudoersDir("## @includedir /etc/sudoers.d\n")).toBe(false);
    expect(readsSudoersDir("@includedir /etc/sudoers.local\n")).toBe(false);
    expect(readsSudoersDir(NO_INCLUDE)).toBe(false);
  });
});

describe("ElevatePreflight.checkSystem", () => {
  test("a machine with what the helper needs passes and gives the sudo version", async () => {
    expect(await new ElevatePreflight(new FakeElevate()).checkSystem(accounts)).toEqual([1, 9, 15]);
  });

  test("one error lists every failed check, and nothing is changed", async () => {
    const machine = new FakeElevate();
    machine.cpu = "ia32";
    machine.visudoInstalled = false;
    machine.sockets.clear();
    machine.readOnly.add("/usr/local/libexec");
    machine.addAccounts();
    const message = await failure(
      new ElevatePreflight(machine).checkSystem({ users: ["alice", "ldapuser"], runAs: ["root", "ghost"] }),
    );
    expect(message).toContain("Nothing was changed");
    expect(message).toContain("the CPU architecture ia32 has no helper build");
    expect(message).toContain("visudo is not installed");
    expect(message).toContain("/dev/log is not a socket");
    expect(message).toContain("the session user ldapuser is not in /etc/passwd");
    expect(message).toContain("LDAP or sssd");
    expect(message).toContain("the run-as user ghost is not in /etc/passwd");
    expect(message).toContain("/usr/local/libexec cannot be written");
    expect(machine.log).toEqual([]);
  });

  test("a missing sudo and an old sudo are refused", async () => {
    const missing = new FakeElevate();
    missing.sudoText = undefined;
    expect(await failure(new ElevatePreflight(missing).checkSystem(accounts))).toContain("sudo is not installed");

    const old = new FakeElevate();
    old.sudoText = "Sudo version 1.7.10p9\n";
    expect(await failure(new ElevatePreflight(old).checkSystem(accounts))).toContain("sudo 1.7.10 is too old");
  });

  test("a run-as user whose group is not in /etc/group is refused", async () => {
    const machine = new FakeElevate();
    machine.local.set("/etc/group", new TextEncoder().encode("root:x:0:\n"));
    const message = await failure(new ElevatePreflight(machine).checkSystem({ users: ["alice"], runAs: ["deploy"] }));
    expect(message).toContain("the group 4000 of the run-as user deploy is not in /etc/group");
  });
});

describe("the include line of /etc/sudoers.d", () => {
  test("no change is needed when /etc/sudoers reads the folder", async () => {
    const plan = await new ElevatePreflight(new FakeElevate()).planSudoers([1, 9, 15]);
    expect(plan.needed).toBe(false);
  });

  test("the line is @includedir from sudo 1.9.1 and #includedir before", async () => {
    const machine = new FakeElevate();
    noInclude(machine);
    const preflight = new ElevatePreflight(machine);
    expect((await preflight.planSudoers([1, 9, 1])).line).toBe("@includedir /etc/sudoers.d");
    expect((await preflight.planSudoers([1, 8, 31])).line).toBe("#includedir /etc/sudoers.d");
  });

  test("the plan names the files that sudo starts to read, and skips names with a dot or a ~", async () => {
    const machine = new FakeElevate();
    noInclude(machine);
    machine.listings.set("/etc/sudoers.d", ["README", "90-cloud", "old.bak", "edit~", "claude-rc-elevate"]);
    const plan = await new ElevatePreflight(machine).planSudoers([1, 9, 15]);
    expect(plan.activated).toEqual([
      "/etc/sudoers.d/README",
      "/etc/sudoers.d/90-cloud",
      "/etc/sudoers.d/claude-rc-elevate",
    ]);
  });

  test("without --fix-sudoers or --interactive it stops, names both flags, and changes nothing", async () => {
    const machine = new FakeElevate();
    noInclude(machine);
    machine.listings.set("/etc/sudoers.d", ["90-cloud"]);
    const preflight = new ElevatePreflight(machine);
    const plan = await preflight.planSudoers([1, 9, 15]);
    const io = ui();
    const message = await failure(preflight.approveSudoers(plan, {}, io.ui));
    expect(message).toContain("--fix-sudoers");
    expect(message).toContain("--interactive");
    expect(message).toContain("Nothing was changed");
    expect(io.out.join("\n")).toContain("/etc/sudoers.d/90-cloud");
    expect(machine.log).toEqual([]);
  });

  test("--interactive asks, a yes allows the change and a no stops", async () => {
    const machine = new FakeElevate();
    noInclude(machine);
    const preflight = new ElevatePreflight(machine);
    const plan = await preflight.planSudoers([1, 9, 15]);

    const yes = ui("y");
    await preflight.approveSudoers(plan, { interactive: true }, yes.ui);
    expect(yes.asked).toEqual(['Add "@includedir /etc/sudoers.d" to /etc/sudoers? A backup is kept. [y/N] ']);

    const no = ui("n");
    expect(await failure(preflight.approveSudoers(plan, { interactive: true }, no.ui))).toContain("was not changed");
  });

  test("--fix-sudoers allows the change without a question", async () => {
    const machine = new FakeElevate();
    noInclude(machine);
    const preflight = new ElevatePreflight(machine);
    const io = ui();
    await preflight.approveSudoers(await preflight.planSudoers([1, 9, 15]), { fixSudoers: true }, io.ui);
    expect(io.asked).toEqual([]);
  });

  test("the line is added after visudo checked the new text, and the old file is kept as a backup", async () => {
    const machine = new FakeElevate();
    noInclude(machine, "Defaults env_reset");
    const preflight = new ElevatePreflight(machine);
    const plan = await preflight.planSudoers([1, 9, 15]);
    const backup = await preflight.addInclude(plan, new Date("2026-12-02T15:04:05.678Z"));

    const added = "Defaults env_reset\n\n# Added by claude-rc-launcher elevate install\n@includedir /etc/sudoers.d\n";
    expect(machine.visudoSaw).toEqual([added]);
    expect(backup).toBe("/etc/sudoers.bak-claude-rc-20261202T150405");
    expect(text(machine.files.get("/etc/sudoers")?.data)).toBe(added);
    expect(machine.files.get("/etc/sudoers")?.mode).toBe(0o440);
    expect(text(machine.files.get(backup ?? "")?.data)).toBe("Defaults env_reset");
    expect(machine.log.filter((line) => line.startsWith("rename"))).toEqual([
      `rename ${backup}`,
      "rename /etc/sudoers",
    ]);
  });

  test("a refusal of visudo leaves /etc/sudoers as it was, with no backup and no temporary file", async () => {
    const machine = new FakeElevate();
    noInclude(machine);
    machine.visudoAnswer = { code: 1, stdout: "", stderr: "/etc/sudoers.d/90-cloud: syntax error near line 3" };
    const preflight = new ElevatePreflight(machine);
    const message = await failure(preflight.addInclude(await preflight.planSudoers([1, 9, 15])));
    expect(message).toContain("syntax error near line 3");
    expect(machine.files.has("/etc/sudoers")).toBe(false);
    expect(text(machine.local.get("/etc/sudoers"))).toBe(NO_INCLUDE);
    expect(machine.temps.size).toBe(0);
  });
});
