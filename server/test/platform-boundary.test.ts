import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

// The Linux binary must hold no Windows code. This test starts at server/src/index.ts and follows each relative value
// import, re-export, import() and require(). Bun.Transpiler.scanImports skips "import type", "export type" and an
// import whose specifiers are all inline "type" specifiers, as the bundler does. If the walk reaches a file under win/,
// a winwiring.ts or a Windows*.ts file, the test fails and prints the import chain.

const SRC = join(import.meta.dir, "..", "src");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** A file below server/src, as a path with forward slashes, such as "ssh/node/wiring.ts". */
type SrcFile = string;

/** True for a file that only the Windows entry point may reach. */
function isWindowsFile(file: SrcFile): boolean {
  const name = posix.basename(file);

  return file.startsWith("win/") || name === "winwiring.ts" || /^Windows.*\.ts$/.test(name);
}

/** The relative specifiers of the value imports in the code of a file. */
function valueImports(code: string): string[] {
  return transpiler
    .scanImports(code)
    .map((found) => found.path)
    .filter((specifier) => specifier.startsWith("."));
}

/**
 * The file that a specifier names. A target outside server/src and a declaration file hold no code of the binary,
 * so they are leaves and give null. A target inside server/src that does not exist throws.
 */
function resolveImport(from: SrcFile, specifier: string): SrcFile | null {
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));

  if (base.startsWith("../")) return null;
  const stem = base.replace(/\.js$/, "");

  for (const candidate of [stem, `${stem}.ts`, `${stem}/index.ts`]) {
    if (candidate.endsWith(".ts") && existsSync(join(SRC, candidate))) return candidate;
  }

  // A generated file can be missing. Its declaration file (web/embedded.d.ts) has no code, so the walk stops there.
  if (existsSync(join(SRC, `${stem}.d.ts`))) return null;
  throw new Error(`${from} imports "${specifier}", which names no file in server/src`);
}

/** Each file that the walk reaches from the entry, with the import chain from the entry to it. */
function walk(entry: SrcFile): Map<SrcFile, SrcFile[]> {
  const chains = new Map<SrcFile, SrcFile[]>([[entry, [entry]]]);
  const queue: SrcFile[] = [entry];

  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const chain = chains.get(file) ?? [file];

    for (const specifier of valueImports(readFileSync(join(SRC, file), "utf8"))) {
      const target = resolveImport(file, specifier);

      if (target === null || chains.has(target)) continue;
      chains.set(target, [...chain, target]);
      queue.push(target);
    }
  }

  return chains;
}

/** The chains of the Windows files that the walk reaches, one line each. */
function windowsChains(entry: SrcFile): string[] {
  return [...walk(entry)]
    .filter(([file]) => isWindowsFile(file))
    .map(([, chain]) => chain.join(" -> "))
    .sort();
}

describe("the import walk", () => {
  test("follows value imports, re-exports, import() and require()", () => {
    const code = [
      'import { a } from "./a";',
      'import b from "./b";',
      'import "./c";',
      'export { d } from "./d";',
      'export * from "./e";',
      'import { type F, g } from "./g";',
      'const h = await import("./h");',
      'const i = require("./i");',
      'import { j } from "node:fs";',
      "console.log(a, b, g, h, i, j);",
    ].join("\n");

    expect(valueImports(code)).toEqual(["./a", "./b", "./c", "./d", "./e", "./g", "./h", "./i"]);
  });

  test("skips import type, export type and imports of inline types only", () => {
    const code = [
      'import type { A } from "./a";',
      'export type { B } from "./b";',
      'import { type C, type D } from "./c";',
      'export { type E } from "./e";',
      "export const x: A | C | D = 1;",
    ].join("\n");

    expect(valueImports(code)).toEqual([]);
  });

  test("finds a Windows file by its folder or its name", () => {
    expect(isWindowsFile("win/pipe.ts")).toBe(true);
    expect(isWindowsFile("ssh/node/winwiring.ts")).toBe(true);
    expect(isWindowsFile("ssh/node/WindowsGrantPlatform.ts")).toBe(true);
    expect(isWindowsFile("ssh/node/wiring.ts")).toBe(false);
    expect(isWindowsFile("sessions/background/linux.ts")).toBe(false);
  });

  // A walker that reaches nothing would pass the real check below, so these tests prove that it walks.
  test("reaches the node entry and the Linux SSH wiring from index.ts", () => {
    const reached = walk("index.ts");

    expect(reached.has("nodemain.ts")).toBe(true);
    expect(reached.has("ssh/node/wiring.ts")).toBe(true);
  });

  test("reaches the Windows files from index.win.ts", () => {
    const chains = windowsChains("index.win.ts");

    expect(chains.some((chain) => chain.endsWith(" -> win/pipe.ts"))).toBe(true);
    expect(chains.some((chain) => chain.endsWith(" -> ssh/node/winwiring.ts"))).toBe(true);
  });
});

/** True for a file under platform/linux/. */
function isLinuxPlatformFile(file: SrcFile): boolean {
  return file.startsWith("platform/linux/");
}

/** The chains of the files under platform/linux/ that the walk reaches, one line each. */
function linuxChains(entry: SrcFile): string[] {
  return [...walk(entry)]
    .filter(([file]) => isLinuxPlatformFile(file))
    .map(([, chain]) => chain.join(" -> "))
    .sort();
}

// The Linux files that index.win.ts still reaches. Each task of the platform-folders refactor that moves one of
// them under platform/linux/ or cuts its import from the Windows side removes its entry. The list ends empty and
// then goes away. Until then this test fails when a file leaves the walk, so no entry stays by mistake.
const LINUX_DEBT: readonly string[] = [
  "instances/InstanceService.ts",
  "instances/daemonunit.ts",
  "instances/owner.ts",
  "instances/trust.ts",
  "instances/unit.ts",
  "sessions/background/LinuxBackground.ts",
  "sessions/background/linux.ts",
  "ssh/node/LinuxGrantPlatform.ts",
  "ssh/node/LinuxSshdMachine.ts",
  "ssh/node/SshControl.ts",
  "ssh/node/sshdcommand.ts",
  "ssh/node/wiring.ts",
  "updates/installs.ts",
  "updates/realupdate.ts",
  "updates/serviceupdate.ts",
];

describe("the platform boundary", () => {
  test("index.win.ts reaches no file under platform/linux/", () => {
    expect(linuxChains("index.win.ts")).toEqual([]);
  });

  test("index.win.ts still reaches exactly the listed Linux debt", () => {
    const reached = [...walk("index.win.ts").keys()].filter((file) => LINUX_DEBT.includes(file));

    expect(reached.sort()).toEqual([...LINUX_DEBT].sort());
  });

  test("index.ts reaches no Windows file through value imports", () => {
    expect(windowsChains("index.ts")).toEqual([]);
  });
});
