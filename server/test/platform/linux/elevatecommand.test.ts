import { describe, expect, test } from "bun:test";
import { jwkFingerprint } from "../../../src/authentik";
import { parseElevateInstall, runElevateCommand } from "../../../src/platform/linux/elevatecommand";
import { ElevateInstaller, ELEVATE_CONFIG_PATH, ELEVATE_STATE_DIR, ELEVATE_SUDOERS_PATH } from "../../../src/sudo";
import type { ComponentResult } from "../../../src/updates";
import { FakeElevate, makeKey } from "../../sudo/node/fakeelevate";

const key = makeKey("kid-a");

const INSTALL_ARGS = [
  "--issuer",
  "https://auth.example.com/application/o/claude-rc-sudo/",
  "--client-id",
  "sudo-client",
  "--user",
  "alice",
  "--user",
  "bob",
  "--approver",
  "boss",
  "--key-file",
  "/tmp/key.json",
  "--key-fingerprint",
  jwkFingerprint(key),
  "--helper",
  "/tmp/helper",
];

function setup(): { machine: FakeElevate; installer: ElevateInstaller } {
  const machine = new FakeElevate();
  machine.local.set("/tmp/helper", new TextEncoder().encode("#!helper"));
  machine.local.set("/tmp/key.json", new TextEncoder().encode(JSON.stringify({ keys: [key] })));
  return { machine, installer: new ElevateInstaller(machine, { version: "dev" }) };
}

async function run(
  args: (string | undefined)[],
  options: { platform?: NodeJS.Platform; ask?: (question: string) => Promise<string> } = {},
  fixture = setup(),
): Promise<{ code: number; out: string[]; err: string[]; machine: FakeElevate }> {
  const out: string[] = [];
  const err: string[] = [];

  const code = await runElevateCommand(args[0], args.slice(1) as string[], {
    installer: fixture.installer,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ask: options.ask ?? (() => Promise.resolve("n")),
    platform: options.platform ?? "linux",
  });

  return { code, out, err, machine: fixture.machine };
}

describe("runElevateCommand", () => {
  test("a platform that is not Linux exits 1 and touches nothing", async () => {
    const result = await run(["install", ...INSTALL_ARGS], { platform: "win32" });
    expect(result.code).toBe(1);
    expect(result.err).toEqual(["the sudo helper works on Linux only"]);
    expect(result.machine.log).toEqual([]);
  });

  test("no word, or a wrong word, exits 2 with the usage", async () => {
    for (const word of [undefined, "frobnicate"]) {
      const result = await run([word]);
      expect(result.code).toBe(2);
      expect(result.err[0]).toStartWith("usage: claude-rc-launcher elevate install|remove|status");
    }
  });

  test("install exits 0 and prints the fingerprint and the paths", async () => {
    const result = await run(["install", ...INSTALL_ARGS]);
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`sudo key fingerprint: ${jwkFingerprint(key)}`);
    expect(result.out.join("\n")).toContain(ELEVATE_SUDOERS_PATH);
    expect(result.machine.files.has(ELEVATE_CONFIG_PATH)).toBe(true);
  });

  test("install with --user twice writes both users", async () => {
    const result = await run(["install", ...INSTALL_ARGS]);
    const sudoers = new TextDecoder().decode(result.machine.files.get(ELEVATE_SUDOERS_PATH)?.data);
    expect(sudoers).toContain("alice ALL=");
    expect(sudoers).toContain("bob ALL=");
  });

  test("install accepts --flag=value", async () => {
    const args = INSTALL_ARGS.flatMap((item, index) =>
      item.startsWith("--") && index % 2 === 0 ? [] : [`${INSTALL_ARGS[index - 1] ?? ""}=${item}`],
    );
    expect((await run(["install", ...args])).code).toBe(0);
  });

  test("a failed install exits 1 and prints the reason", async () => {
    const args = [...INSTALL_ARGS.slice(0, -4), "--key-fingerprint", "0".repeat(64), "--helper", "/tmp/helper"];
    const result = await run(["install", ...args]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("fingerprint");
    expect(result.machine.log).toEqual([]);
  });

  test("a missing fingerprint without --interactive exits 1 with the message", async () => {
    const args = INSTALL_ARGS.filter((_item, index) => index < 12);
    const result = await run(["install", ...args, "--helper", "/tmp/helper"]);
    expect(result.code).toBe(1);
    expect(result.err).toEqual(["confirm the key: pass --key-fingerprint or --interactive"]);
  });

  test("--interactive asks through the ask function", async () => {
    const args = INSTALL_ARGS.filter((_item, index) => index < 12);
    const asked: string[] = [];

    const result = await run(["install", ...args, "--helper", "/tmp/helper", "--interactive"], {
      ask: (question) => {
        asked.push(question);
        return Promise.resolve("y");
      },
    });

    expect(result.code).toBe(0);
    expect(asked).toHaveLength(1);
  });

  test("a missing required flag exits 2", async () => {
    for (const missing of ["--issuer", "--client-id", "--user", "--approver"]) {
      const args: string[] = [];

      for (let index = 0; index < INSTALL_ARGS.length; index += 2) {
        if (INSTALL_ARGS[index] !== missing) args.push(INSTALL_ARGS[index] ?? "", INSTALL_ARGS[index + 1] ?? "");
      }

      const result = await run(["install", ...args]);
      expect(result.code).toBe(2);
      expect(result.err.join(" ")).toContain(missing);
    }
  });

  test("an unknown flag, or a flag without a value, exits 2", async () => {
    expect((await run(["install", ...INSTALL_ARGS, "--frob", "x"])).code).toBe(2);
    expect((await run(["install", ...INSTALL_ARGS, "--user"])).code).toBe(2);
  });

  test("an invalid user name exits 1 and writes nothing", async () => {
    const args = [...INSTALL_ARGS, "--user", "evil,user"];
    const result = await run(["install", ...args]);
    expect(result.code).toBe(1);
    expect(result.machine.log).toEqual([]);
  });

  test("remove exits 0, names what it removed and says that it kept the state folder", async () => {
    const fixture = setup();
    await run(["install", ...INSTALL_ARGS], {}, fixture);
    const result = await run(["remove"], {}, fixture);
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain(`removed ${ELEVATE_SUDOERS_PATH}`);
    const kept = result.out.filter((line) => line.startsWith("kept "));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain(ELEVATE_STATE_DIR);
    expect(fixture.machine.paths()).toEqual([ELEVATE_STATE_DIR]);
  });

  test("status prints a wrong file type", async () => {
    const fixture = setup();
    await run(["install", ...INSTALL_ARGS], {}, fixture);
    fixture.machine.statOf.set(ELEVATE_SUDOERS_PATH, { kind: "link", mode: 0o440, uid: 0 });
    const result = await run(["status"], {}, fixture);
    expect(result.code).toBe(1);
    expect(result.out).toContain(`${ELEVATE_SUDOERS_PATH}: mode 440 owner root (a link)`);
  });

  test("status prints the expected mode of a file with another mode", async () => {
    const fixture = setup();
    await run(["install", ...INSTALL_ARGS], {}, fixture);
    fixture.machine.statOf.set(ELEVATE_SUDOERS_PATH, { kind: "file", mode: 0o666, uid: 0 });
    const result = await run(["status"], {}, fixture);
    expect(result.code).toBe(1);
    expect(result.out).toContain(`${ELEVATE_SUDOERS_PATH}: mode 666 (expected 440) owner root`);
  });

  test("remove on a clean machine says there is nothing to remove", async () => {
    const result = await run(["remove"]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(["nothing to remove"]);
  });

  test("status on a clean machine reports the missing files and exits 1", async () => {
    const result = await run(["status"]);
    expect(result.code).toBe(1);
    expect(result.out.filter((line) => line.includes("missing"))).toHaveLength(4);
  });

  test("status after an install prints the mode, the owner, the node name, the key id and visudo", async () => {
    const fixture = setup();
    await run(["install", ...INSTALL_ARGS, "--node-name", "aihub"], {}, fixture);
    const result = await run(["status"], {}, fixture);
    expect(result.code).toBe(0);
    const all = result.out.join("\n");
    expect(all).toContain("mode 755");
    expect(all).toContain("mode 644");
    expect(all).toContain("mode 700");
    expect(all).toContain("mode 440");
    expect(all).toContain("owner root");
    expect(all).toContain("node: aihub");
    expect(all).toContain("key id: kid-a");
    expect(all).toContain("visudo -c: ok");
    expect(all).toContain("/etc/sudoers reads /etc/sudoers.d: yes");
  });
});

describe("parseElevateInstall", () => {
  test("repeatable flags collect, and --runas and --node-name are read", () => {
    const parsed = parseElevateInstall([
      ...INSTALL_ARGS,
      "--runas",
      "root",
      "--runas",
      "deploy",
      "--node-name",
      "aihub",
      "--interactive",
    ]);
    expect(parsed).toMatchObject({
      users: ["alice", "bob"],
      approvers: ["boss"],
      runAs: ["root", "deploy"],
      nodeName: "aihub",
      interactive: true,
      helperFile: "/tmp/helper",
      keyFile: "/tmp/key.json",
    });
    expect(parsed.fixSudoers).toBeUndefined();
  });

  test("--fix-sudoers is read, and it takes no value", () => {
    expect(parseElevateInstall([...INSTALL_ARGS, "--fix-sudoers"]).fixSudoers).toBe(true);
    expect(() => parseElevateInstall([...INSTALL_ARGS, "--fix-sudoers=yes"])).toThrow("unknown argument");
  });

  describe("update", () => {
    const runUpdate = async (args: string[], result: ComponentResult = { status: "updated", from: "1", to: "2" }) => {
      const releases: (string | undefined)[] = [];
      const out: string[] = [];
      const err: string[] = [];
      const code = await runElevateCommand("update", args, {
        installer: setup().installer,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        ask: () => Promise.resolve("n"),
        platform: "linux",
        updateHelper: (release) => {
          releases.push(release);
          return Promise.resolve(result);
        },
      });
      return { code, out, err, releases };
    };

    test("runs the helper update of the launcher's release and prints the versions", async () => {
      const result = await runUpdate([]);
      expect(result).toEqual({ code: 0, out: ["helper: updated (1 -> 2)"], err: [], releases: [undefined] });
    });

    test("passes --release in both spellings", async () => {
      expect((await runUpdate(["--release", "v1.2.3"])).releases).toEqual(["v1.2.3"]);
      expect((await runUpdate(["--release=v1.2.3"])).releases).toEqual(["v1.2.3"]);
    });

    test("a failed update exits 1 with its error", async () => {
      const result = await runUpdate([], { status: "failed", error: "sum mismatch" });
      expect(result.code).toBe(1);
      expect(result.err).toEqual(["sum mismatch"]);
    });

    test("an unknown argument is a usage error", async () => {
      const result = await runUpdate(["--force"]);
      expect(result.code).toBe(2);
      expect(result.releases).toEqual([]);
    });
  });

  test("--service-user is read as one value", () => {
    expect(parseElevateInstall([...INSTALL_ARGS, "--service-user", "kirill"]).serviceUser).toBe("kirill");
    expect(parseElevateInstall(INSTALL_ARGS).serviceUser).toBeUndefined();
  });

  const REQUIRED = ["--issuer", "https://a.example", "--client-id", "id", "--user", "alice", "--approver", "boss"];

  test("the required flags alone give the options without any optional field", () => {
    expect(parseElevateInstall(REQUIRED)).toEqual({
      issuer: "https://a.example",
      clientId: "id",
      users: ["alice"],
      approvers: ["boss"],
      interactive: false,
    });
  });

  test("each missing required flag has its own message, checked in the order issuer, client id, user, approver", () => {
    expect(() => parseElevateInstall([])).toThrow("missing --issuer");
    expect(() => parseElevateInstall(["--issuer", "x"])).toThrow("missing --client-id");
    expect(() => parseElevateInstall(["--issuer", "x", "--client-id", "y"])).toThrow("missing --user");
    expect(() => parseElevateInstall(["--issuer", "x", "--client-id", "y", "--user", "u"])).toThrow(
      "missing --approver",
    );
  });

  test("--flag=value works for value flags and list flags, and the value may hold an equals sign", () => {
    const parsed = parseElevateInstall([
      "--issuer=https://a.example/?x=1",
      "--client-id=id",
      "--user=alice",
      "--user=bob",
      "--approver=boss",
      "--key-fingerprint=abc",
      "--runas=root",
    ]);
    expect(parsed.issuer).toBe("https://a.example/?x=1");
    expect(parsed.users).toEqual(["alice", "bob"]);
    expect(parsed.keyFingerprint).toBe("abc");
    expect(parsed.runAs).toEqual(["root"]);
  });

  test("a value flag given twice is an error, in both spellings", () => {
    expect(() => parseElevateInstall([...REQUIRED, "--issuer", "y"])).toThrow("--issuer was given twice");
    expect(() => parseElevateInstall([...REQUIRED, "--node-name=a", "--node-name", "b"])).toThrow(
      "--node-name was given twice",
    );
  });

  test("a flag at the end without a value says that it needs a value", () => {
    expect(() => parseElevateInstall([...REQUIRED, "--helper"])).toThrow("--helper needs a value");
    expect(() => parseElevateInstall([...REQUIRED, "--runas"])).toThrow("--runas needs a value");
  });

  test("a flag takes the next argument as its value, even when that looks like a flag", () => {
    expect(parseElevateInstall([...REQUIRED, "--node-name", "--interactive"]).nodeName).toBe("--interactive");
  });

  test("an unknown argument, a stray word and --interactive with a value are named in the error", () => {
    expect(() => parseElevateInstall([...REQUIRED, "--frob"])).toThrow("unknown argument --frob");
    expect(() => parseElevateInstall([...REQUIRED, "stray"])).toThrow("unknown argument stray");
    expect(() => parseElevateInstall([...REQUIRED, "--interactive=yes"])).toThrow("unknown argument --interactive=yes");
    expect(() => parseElevateInstall([...REQUIRED, "--frob=1"])).toThrow("unknown argument --frob=1");
  });

  test("an empty value after = is kept as an empty string", () => {
    expect(parseElevateInstall([...REQUIRED, "--node-name="]).nodeName).toBe("");
  });
});

describe("parseElevateInstall, device flags", () => {
  const USERS = ["--user", "alice", "--helper", "/tmp/helper"];
  const AUTHENTIK = ["--issuer", "https://a.example", "--client-id", "id", "--approver", "boss"];
  const hex = (digit: string): string => digit.repeat(64);

  test("devices alone are enough: no --issuer, --client-id or --approver", () => {
    const parsed = parseElevateInstall([...USERS, "--device-key", "/tmp/a.json", "--device-fingerprint", hex("a")]);
    expect(parsed.devices).toEqual([{ keyFile: "/tmp/a.json", fingerprint: hex("a") }]);
    expect(parsed.issuer).toBeUndefined();
    expect(parsed.approvers).toBeUndefined();
  });

  test("the nth fingerprint, name and approver belong to the nth key", () => {
    const parsed = parseElevateInstall([
      ...USERS,
      ...AUTHENTIK,
      "--device-key",
      "/tmp/a.json",
      "--device-fingerprint",
      hex("a"),
      "--device-name",
      "Phone",
      "--device-approver",
      "kim",
      "--device-key=/tmp/b.json",
      "--device-fingerprint=" + hex("b"),
      "--device-name=Tablet",
      "--device-approver=boss",
    ]);
    expect(parsed.issuer).toBe("https://a.example");
    expect(parsed.devices).toEqual([
      { keyFile: "/tmp/a.json", fingerprint: hex("a"), name: "Phone", approver: "kim" },
      { keyFile: "/tmp/b.json", fingerprint: hex("b"), name: "Tablet", approver: "boss" },
    ]);
  });

  test("a device flag count that does not match the keys is a usage error", () => {
    const keys = ["--device-key", "/tmp/a.json", "--device-key", "/tmp/b.json"];
    expect(() => parseElevateInstall([...USERS, ...keys, "--device-fingerprint", hex("a")])).toThrow(
      "--device-fingerprint was given 1 time, and --device-key 2",
    );
    expect(() =>
      parseElevateInstall([...USERS, ...keys, "--device-name", "A", "--device-name", "B", "--device-name", "C"]),
    ).toThrow("--device-name");
    expect(() => parseElevateInstall([...USERS, ...keys, "--device-approver", "x"])).toThrow("--device-approver");
  });

  test("a device flag without --device-key is a usage error", () => {
    expect(() => parseElevateInstall([...USERS, ...AUTHENTIK, "--device-name", "Phone"])).toThrow(
      "--device-name needs --device-key",
    );
  });

  test("authentik flags given partly are a usage error, with or without devices", () => {
    const device = ["--device-key", "/tmp/a.json"];
    expect(() => parseElevateInstall([...USERS, ...device, "--issuer", "https://a.example"])).toThrow("--client-id");
    expect(() => parseElevateInstall([...USERS, ...device, "--client-id", "id"])).toThrow("--issuer");
    expect(() => parseElevateInstall([...USERS, ...device, "--approver", "boss"])).toThrow("--issuer");
    expect(() => parseElevateInstall([...USERS, ...device, "--key-file", "/tmp/k.json"])).toThrow("--issuer");
    expect(() =>
      parseElevateInstall([...USERS, "--issuer", "https://a.example", "--client-id", "id", ...device]),
    ).toThrow("--approver");
  });

  test("without any signer the message names both ways", () => {
    expect(() => parseElevateInstall(USERS)).toThrow("--issuer");
    expect(() => parseElevateInstall(USERS)).toThrow("--device-key");
  });

  test("an install with only devices runs through the command and writes devices without authentik", async () => {
    const fixture = setup();
    const phone = makeKey("p");
    fixture.machine.local.set("/tmp/phone.json", new TextEncoder().encode(JSON.stringify(phone)));
    const result = await run(
      [
        "install",
        "--user",
        "alice",
        "--helper",
        "/tmp/helper",
        "--device-key",
        "/tmp/phone.json",
        "--device-fingerprint",
        jwkFingerprint(phone),
      ],
      {},
      fixture,
    );
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const config = JSON.parse(new TextDecoder().decode(fixture.machine.files.get(ELEVATE_CONFIG_PATH)?.data)) as Record<
      string,
      unknown
    >;
    expect(config.issuer).toBeUndefined();
    expect(config.devices).toHaveLength(1);
  });
});
