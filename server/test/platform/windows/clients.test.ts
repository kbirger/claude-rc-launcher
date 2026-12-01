import { beforeEach, describe, expect, test } from "bun:test";
import {
  findWindowsClients,
  makeRegQuery,
  parseRegQuery,
  readWindowsRegistered,
  resetWindowsRegistryLog,
  WIN_REG_KEY,
  WIN_REG_VALUE,
} from "../../../src/platform/windows/clients";
import type { RegQueryResult } from "../../../src/platform/windows/clients";
import { createClientVersions } from "../../../src/updates/updater";
import type { ClientVersionIo } from "../../../src/updates/updater";

beforeEach(() => {
  resetWindowsRegistryLog();
});

describe("readWindowsRegistered", () => {
  const run = (reg: RegQueryResult) => {
    const logs: string[] = [];
    const registeredClients = readWindowsRegistered(
      () => reg,
      (item) => logs.push(item),
    );
    return { registeredClients, logs };
  };

  const okv = (data: string): RegQueryResult => ({ status: "ok", data });

  test("it asks for HKLM\\SOFTWARE\\claude-rc and Client", () => {
    const calls: string[][] = [];
    expect(readWindowsRegistered((key, value) => (calls.push([key, value]), okv("C:\\x\\claude-rc.exe")))).toEqual([
      "C:\\x\\claude-rc.exe",
    ]);
    expect(calls).toEqual([["HKLM\\SOFTWARE\\claude-rc", "Client"]]);
    expect([WIN_REG_KEY, WIN_REG_VALUE]).toEqual(["HKLM\\SOFTWARE\\claude-rc", "Client"]);
  });

  test("an ok value gives its path", () => {
    expect(run(okv("C:\\Program Files\\claude-rc\\bin\\claude-rc.exe")).registeredClients).toEqual([
      "C:\\Program Files\\claude-rc\\bin\\claude-rc.exe",
    ]);
  });

  test("a missing value gives [] and no log", () => {
    const { registeredClients: item, logs } = run({ status: "missing" });
    expect(item).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("an error gives [] and one log line, once for repeated calls", () => {
    const logs: string[] = [];
    const regQuery = (): RegQueryResult => ({ status: "error", message: "reg.exe exit 5" });
    for (let index = 0; index < 3; index++)
      expect(readWindowsRegistered(regQuery, (item) => logs.push(item))).toEqual([]);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("reg.exe exit 5");
  });

  test("a value that fails validation gives [] and one log line", () => {
    const { registeredClients: item, logs } = run(okv("\\\\server\\share\\claude-rc.exe"));
    expect(item).toEqual([]);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("not a local path to claude-rc.exe");
  });

  test("UNC, relative, .. , wrong name and control characters give []", () => {
    for (const value of [
      "\\\\srv\\share\\claude-rc.exe",
      "C:\\a\\..\\claude-rc.exe",
      "claude-rc.exe",
      "C:\\x\\other.exe",
      "C:\\x\\claude-rc.exe\u0001",
      "C:\\x\\a\nb\\claude-rc.exe",
      "C:claude-rc.exe",
      "C:\\x\\",
    ]) {
      expect(run(okv(value)).registeredClients).toEqual([]);
    }
  });

  test("another letter case of claude-rc.exe is accepted", () => {
    expect(run(okv("C:\\x\\CLAUDE-RC.EXE")).registeredClients).toEqual(["C:\\x\\CLAUDE-RC.EXE"]);
  });

  test("a registry value that feeds the reader gives its path", () => {
    expect(readWindowsRegistered(() => okv("C:\\x\\claude-rc.exe"))).toEqual(["C:\\x\\claude-rc.exe"]);
  });
});

describe("registry value on Windows", () => {
  const SAMPLE =
    "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\claude-rc\r\n    Client    REG_SZ    C:\\Program Files\\claude-rc\\bin\\claude-rc.exe\r\n\r\n";
  test("parseRegQuery reads a path with spaces", () => {
    expect(parseRegQuery(0, SAMPLE, "", "Client")).toEqual({
      status: "ok",
      data: "C:\\Program Files\\claude-rc\\bin\\claude-rc.exe",
    });
  });
  test("exit 1 with no output is missing; other failures are errors", () => {
    expect(
      parseRegQuery(1, "", "ERROR: The system was unable to find the specified registry key or value.", "Client"),
    ).toEqual({ status: "missing" });
    expect(parseRegQuery(1, "", "", "Client")).toEqual({ status: "missing" });
    expect(parseRegQuery(1, "", "ERROR: Access is denied.", "Client").status).toBe("error");
    expect(parseRegQuery(2, "", "boom", "Client").status).toBe("error");
    expect(parseRegQuery(null, "", "", "Client").status).toBe("error");
    expect(parseRegQuery(0, "garbage", "", "Client").status).toBe("error");
  });
  test("makeRegQuery runs reg.exe from SystemRoot with an argument array and a 2 s timeout", () => {
    const calls: unknown[] = [];
    const regQuery = makeRegQuery(
      { SystemRoot: "D:\\Win" },
      (item, entry) => (calls.push([item, entry]), { exitCode: 0, stdout: SAMPLE, stderr: "" }),
    );
    expect(regQuery("HKLM\\SOFTWARE\\claude-rc", "Client").status).toBe("ok");
    expect(calls).toEqual([
      [
        ["D:\\Win\\System32\\reg.exe", "query", "HKLM\\SOFTWARE\\claude-rc", "/v", "Client", "/reg:64"],
        { timeout: 2000 },
      ],
    ]);
    makeRegQuery({}, (item) => (calls.push(item), { exitCode: 1, stdout: "", stderr: "" }))("k", "v");
    expect((calls[1] as string[])[0]).toBe("C:\\Windows\\System32\\reg.exe");
  });
  test("a thrown spawn is an error", () => {
    const regQuery = makeRegQuery({}, () => {
      throw new Error("spawn failed");
    });
    expect(regQuery("k", "v")).toEqual({ status: "error", message: "spawn failed" });
  });
});

describe("findWindowsClients", () => {
  const fs = (files: string[]) => ({
    exists: (file: string) => files.includes(file),
    realpath: (file: string) => file,
  });

  test("a quoted PATH segment is unquoted", () => {
    const item = "C:\\Program Files\\x\\claude-rc.exe";
    expect(
      findWindowsClients({ ...fs([item]), pathEnv: 'C:\\Windows; "C:\\Program Files\\x" ', registered: [] }),
    ).toEqual([item]);
  });
  test("PATH is split on ; and claude-rc.exe is looked up in each directory", () => {
    const sys = fs(["C:\\tools\\claude-rc.exe"]);
    expect(findWindowsClients({ ...sys, pathEnv: "C:\\Windows;C:\\tools", registered: [] })).toEqual([
      "C:\\tools\\claude-rc.exe",
    ]);
  });
  test("Program Files is searched without a PATH entry", () => {
    const item = "C:\\Program Files\\claude-rc\\claude-rc.exe";
    expect(
      findWindowsClients({ ...fs([item]), pathEnv: "", programFiles: "C:\\Program Files", registered: [] }),
    ).toEqual([item]);
  });
  test("both Program Files defaults are found without a PATH entry, each real file once", () => {
    const item = "C:\\Program Files\\claude-rc\\bin\\claude-rc.exe";
    const entry = "C:\\Program Files\\claude-rc\\claude-rc.exe";
    const base = { pathEnv: "", programFiles: "C:\\Program Files", registered: [] };
    expect(findWindowsClients({ ...fs([item]), ...base })).toEqual([item]);
    expect(findWindowsClients({ ...fs([entry]), ...base })).toEqual([entry]);
    expect(findWindowsClients({ ...fs([item, entry]), ...base })).toEqual([item, entry]);
    expect(findWindowsClients({ ...fs([item, entry]), ...base, registered: [item] })).toEqual([item, entry]);
  });
  test("registered paths are deduplicated without regard to case", () => {
    const item = "C:\\Program Files\\claude-rc\\claude-rc.exe";
    const entry = {
      exists: (file: string) => file.toLowerCase() === item.toLowerCase(),
      realpath: (file: string) => file,
    };
    expect(
      findWindowsClients({
        ...entry,
        pathEnv: "",
        programFiles: "C:\\Program Files",
        registered: ["c:\\program files\\claude-rc\\CLAUDE-RC.exe"],
      }),
    ).toEqual(["c:\\program files\\claude-rc\\CLAUDE-RC.exe"]);
  });

  test("the registry entry comes first and a case variant is listed once", () => {
    const found = findWindowsClients({
      pathEnv: "C:\\Tools;C:\\Bin",
      programFiles: "C:\\Program Files",
      registered: ["C:\\Program Files\\claude-rc\\bin\\claude-rc.exe"],
      exists: (path) => ["C:\\Program Files\\claude-rc\\bin\\claude-rc.exe", "C:\\Bin\\claude-rc.exe"].includes(path),
      realpath: (path) => (path.startsWith("C:\\Program") ? "c:\\program files\\claude-rc\\bin\\claude-rc.exe" : path),
    });
    expect(found).toEqual(["c:\\program files\\claude-rc\\bin\\claude-rc.exe", "C:\\Bin\\claude-rc.exe"]);
  });
});

describe("createClientVersions with the Windows lookup", () => {
  test("a registered path with spaces is passed to the run as one argument", async () => {
    const value = "C:\\Program Files\\claude-rc\\claude-rc.exe";
    const calls: string[][] = [];
    const env = {
      run: () => ({ code: 1, stdout: "", stderr: "" }),
      runAsync: (args: string[]) => {
        calls.push(args);
        return Promise.resolve({ code: 0, stdout: "claude-rc 0.9.1\n", stderr: "" });
      },
    } as unknown as ClientVersionIo;
    const clients = () =>
      findWindowsClients({
        pathEnv: "",
        registered: [value],
        exists: (file) => file === value,
        realpath: (file) => file,
      });
    expect(await createClientVersions(env, { clients })()).toEqual([{ path: value, version: "0.9.1" }]);
    expect(calls).toEqual([[value, "--version"]]);
  });
});
