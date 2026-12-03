import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

// The two entry points must not reach the code of the other platform. This test starts at server/src/index.ts or at
// server/src/index.win.ts and follows each relative value import, re-export, import() and require().
// Bun.Transpiler.scanImports skips "import type", "export type" and an import whose specifiers are all inline "type"
// specifiers, as the bundler does. The Linux binary must hold no Windows code: if the walk from index.ts reaches a file
// under platform/windows/, the test fails and prints the import chain. The Windows binary must hold no Linux driver
// code: the walk from index.win.ts must reach no file under platform/linux/.

const SRC = join(import.meta.dir, "..", "src");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** A file below server/src, as a path with forward slashes, such as "platform/linux/ssh.ts". */
type SrcFile = string;

/** True for a file that only the Windows entry point may reach. */
function isWindowsFile(file: SrcFile): boolean {
  return file.startsWith("platform/windows/");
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

  // A text import, such as an authentik expression in Python, is data in the binary. It imports nothing, so it is a leaf.
  if (posix.extname(base) !== "" && existsSync(join(SRC, base))) return null;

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

  test("finds a Windows file by its folder", () => {
    expect(isWindowsFile("platform/windows/pipe.ts")).toBe(true);
    expect(isWindowsFile("platform/windows/ssh.ts")).toBe(true);
    expect(isWindowsFile("platform/windows/WindowsGrantPlatform.ts")).toBe(true);
    expect(isWindowsFile("platform/linux/ssh.ts")).toBe(false);
    expect(isWindowsFile("platform/linux/background.ts")).toBe(false);
  });

  // A walker that reaches nothing would pass the real check below, so these tests prove that it walks.
  test("reaches the node entry and the Linux SSH wiring from index.ts", () => {
    const reached = walk("index.ts");

    expect(reached.has("nodemain.ts")).toBe(true);
    expect(reached.has("platform/linux/ssh.ts")).toBe(true);
  });

  test("reaches the Windows files from index.win.ts", () => {
    const chains = windowsChains("index.win.ts");

    expect(chains.some((chain) => chain.endsWith(" -> platform/windows/pipe.ts"))).toBe(true);
    expect(chains.some((chain) => chain.endsWith(" -> platform/windows/ssh.ts"))).toBe(true);
  });

  // The lint rule does not tell a type import from a value import, so this walk keeps platform/driver.ts types-only.
  test("the walk from index.win.ts reaches platform/windows/index.ts and nodemain.ts, and never platform/driver.ts as a value", () => {
    const reached = walk("index.win.ts");

    expect(reached.has("platform/windows/index.ts")).toBe(true);
    expect(reached.has("nodemain.ts")).toBe(true);
    expect(reached.has("platform/driver.ts")).toBe(false);
  });

  // The lint rule does not tell a type import from a value import, so this walk keeps platform/driver.ts types-only.
  test("the walk from index.ts reaches platform/linux/index.ts and nodemain.ts, and never platform/driver.ts as a value", () => {
    const reached = walk("index.ts");

    expect(reached.has("platform/linux/index.ts")).toBe(true);
    expect(reached.has("nodemain.ts")).toBe(true);
    expect(reached.has("platform/driver.ts")).toBe(false);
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

describe("the platform boundary", () => {
  test("index.win.ts reaches no file under platform/linux/", () => {
    expect(linuxChains("index.win.ts")).toEqual([]);
  });

  test("index.ts reaches no Windows file through value imports", () => {
    expect(windowsChains("index.ts")).toEqual([]);
  });
});
