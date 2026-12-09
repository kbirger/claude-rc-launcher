import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// shared/contracts/ holds wire types only. The web and the server import them with `import type`, so no file there may
// produce JavaScript or reach anything outside the folder.

const FOLDER = join(import.meta.dir, "..", "..", "..", "shared", "contracts");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** The files of the contracts folder with their text. */
function contractFiles(): { name: string; text: string }[] {
  return readdirSync(FOLDER)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => ({ name, text: readFileSync(join(FOLDER, name), "utf8") }));
}

/** The import and export-from statements of a text, each as the whole statement. */
function moduleStatements(text: string): { statement: string; specifier: string }[] {
  // A statement with "from", or a bare `import "x"`.
  const pattern = /^(?:import|export)\b[^;]*?(?:\bfrom\s*|^import\s*)["']([^"']+)["'];?/gms;
  return [...text.matchAll(pattern)].map((match) => ({ statement: match[0], specifier: match[1] }));
}

describe("the contracts folder", () => {
  test("holds at least one TypeScript file", () => {
    expect(contractFiles().length).toBeGreaterThan(0);
  });

  test("each contract file emits no JavaScript", () => {
    for (const { name, text } of contractFiles()) {
      const output = transpiler
        .transformSync(text)
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/^\s*export\s*\{\s*\};?\s*$/gm, "")
        .trim();
      expect({ name, output }).toEqual({ name, output: "" });
    }
  });

  test("a contract file imports only other contract files, as types", () => {
    for (const { name, text } of contractFiles()) {
      for (const { statement, specifier } of moduleStatements(text)) {
        expect({ name, statement, typeOnly: /^(?:import|export)\s+type\b/.test(statement) }).toEqual({
          name,
          statement,
          typeOnly: true,
        });
        expect({ name, specifier, relative: specifier.startsWith("./") }).toEqual({
          name,
          specifier,
          relative: true,
        });
      }
    }
  });
});
