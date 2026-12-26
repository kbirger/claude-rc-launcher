import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import serverLayout, { COMPOSITION_ROOT } from "../../scripts/eslint/serverlayout.js";

// The layout rules of eslint.config.js. The rule cases lint virtual files with the plugin alone, which is fast and
// needs no type information. The config cases read the real eslint.config.js, and the cycle cases lint real files
// through it, so a test fails when a rule or a setting goes from that file. The platform cases lint new code under the
// path of a file that exists, through the real config, because the type-aware parser needs a file of the project.

const root = join(import.meta.dir, "..", "..");

const rules = new ESLint({
  cwd: root,
  overrideConfigFile: true,
  overrideConfig: [
    { files: ["**/*.ts"], languageOptions: { parser: tseslint.parser } },
    {
      files: ["server/src/**/*.ts"],
      plugins: { "server-layout": serverLayout },
      rules: { "server-layout/file-names": "error" },
    },
    { files: ["server/src/**/*.ts"], rules: { "server-layout/imports": "error" } },
  ],
});

const real = new ESLint({ cwd: root });

async function problems(file: string, code: string): Promise<string[]> {
  const results = await rules.lintText(code, { filePath: join(root, file) });

  return results.flatMap((result) =>
    result.messages.map((message) => `${message.ruleId ?? "fatal"}: ${message.message}`),
  );
}

const fails = async (file: string, code: string, rule: string, text: string) => {
  const found = await problems(file, code);

  expect(found.some((line) => line.startsWith(`${rule}:`) && line.includes(text))).toBe(true);
};

const passes = async (file: string, code: string) => {
  expect(await problems(file, code)).toEqual([]);
};

// One real file for each entry of COMPOSITION_ROOT: the type-aware parser needs a file of the project.
const ROOT_FILES = COMPOSITION_ROOT.map((entry) =>
  entry.endsWith("/*.ts") ? entry.replace("*.ts", "node.ts") : entry,
);

const FEATURE = "through its index.ts";
const API = "import an api/ file";
const SHARED = "shared/ never imports";
const HUB = "Hub-only code";
const NODE = "Node-only code";
const imports = "server-layout/imports";
const names = "server-layout/file-names";

describe("rule (a): another feature only through its index.ts", () => {
  test("an internal file of another feature fails, in every import form", async () => {
    await fails("server/src/sessions/x.ts", 'import { A } from "../ssh/hub/SshService";', imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'import type { A } from "../ssh/hub/SshService";', imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'export { A } from "../auth/user";', imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'export * from "../auth/user";', imports, FEATURE);
    await fails("server/src/ssh/node/x.ts", 'import { A } from "../../sessions/Session";', imports, FEATURE);
    await fails("server/src/hosts/api/x.ts", 'import { A } from "../../sessions/api/all";', imports, FEATURE);
    await fails("server/src/platform/windows/x.ts", 'import { A } from "../../ssh/node/files";', imports, FEATURE);
    await fails("server/src/roles.ts", 'import type { A } from "./auth/user";', imports, FEATURE);
  });

  test("dynamic import(), require(), import = require() and type import() fail", async () => {
    await fails("server/src/sessions/x.ts", 'export const a = import("../ssh/hub/SshService");', imports, FEATURE);
    await fails("server/src/sessions/x.ts", "export const a = import(`../ssh/hub/SshService`);", imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'export const a = require("../auth/user");', imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'import a = require("../auth/user");\nexport { a };', imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'export type A = import("../auth/user").User;', imports, FEATURE);
  });

  test("paths that are not in normal form fail", async () => {
    await fails("server/src/sessions/x.ts", 'import { A } from "./../ssh/hub/SshService";', imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'import { A } from "../../src/ssh/hub/SshService";', imports, FEATURE);
    await fails("server/src/sessions/x.ts", 'import { A } from "../ssh/hub/SshService.ts";', imports, FEATURE);
  });

  test("files at depth 3 and 4 are checked", async () => {
    await fails(
      "server/src/ssh/hub/stores/X.ts",
      'import { A } from "../../../sessions/SessionCatalog";',
      imports,
      FEATURE,
    );
    await fails("server/src/ssh/hub/stores/deep/X.ts", 'import { A } from "../../../../auth/user";', imports, FEATURE);
  });

  test("an index, shared/, roles.ts and the own feature pass", async () => {
    await passes(
      "server/src/sessions/x.ts",
      [
        'import { A } from "../ssh";',
        'import { B } from "../ssh/index";',
        'import { C } from "../shared/HttpError";',
        'import { E } from "../roles";',
        'import { F } from "./Session";',
        'import { G } from "node:fs";',
      ].join("\n"),
    );
    await passes("server/src/ssh/node/x.ts", 'import { A } from "../../auth";\nimport { B } from "../TargetStore";');
    await passes(
      "server/src/ssh/hub/stores/x.ts",
      'import { A } from "../../../auth";\nimport { B } from "../GrantStore";',
    );
    await passes("server/src/roles.ts", 'import type { A } from "./auth";');
  });

  test("the composition root is exempt", async () => {
    await passes("server/src/app.ts", 'import { A } from "./auth/api/cli";\nimport { B } from "./ssh/hub/SshService";');
    await passes("server/src/hubmain.ts", 'import { A } from "./ssh/api/local";');
  });
});

describe("rule (b): shared/ imports nothing outside shared/", () => {
  test("a feature or a top file fails, at any depth", async () => {
    await fails("server/src/shared/x.ts", 'import { A } from "../ssh";', imports, SHARED);
    await fails("server/src/shared/x.ts", 'import type { A } from "../roles";', imports, SHARED);
    await fails("server/src/shared/x.ts", 'import { A } from "./../hosts";', imports, SHARED);
    await fails("server/src/shared/text/wrap.ts", 'import { A } from "../../hosts";', imports, SHARED);
  });

  test("a file of shared/ passes", async () => {
    await passes("server/src/shared/x.ts", 'import { A } from "./HttpError";');
    await passes("server/src/shared/text/wrap.ts", 'import { A } from "../HttpError";');
  });
});

describe("rule (c): only the own api/ folder imports an api/ file", () => {
  test("a service or an index fails", async () => {
    await fails("server/src/sessions/x.ts", 'import { A } from "./api/all";', imports, API);
    await fails("server/src/sessions/index.ts", 'export { A } from "./api/all";', imports, API);
    await fails("server/src/ssh/node/x.ts", 'import { A } from "../api/node";', imports, API);
    await fails("server/src/ssh/hub/x.ts", 'import { A } from "../api/hub";', imports, API);
    await fails("server/src/ssh/hub/stores/X.ts", 'import { A } from "../../api/hub";', imports, API);
  });

  test("a file of the same api/ folder passes", async () => {
    await passes("server/src/sessions/api/a.ts", 'import { A } from "./b";\nimport { B } from "../SessionCatalog";');
  });
});

describe("rule (d): hub and node code stay apart in ssh/", () => {
  test("hub to node and node to hub fail", async () => {
    await fails("server/src/ssh/hub/x.ts", 'import { A } from "../node/wiring";', imports, HUB);
    await fails("server/src/ssh/hub/x.ts", 'import { A } from ".././node/wiring";', imports, HUB);
    await fails("server/src/ssh/api/hub.ts", 'import type { A } from "../node/types";', imports, HUB);
    await fails("server/src/ssh/node/x.ts", 'import { A } from "../hub/GrantStore";', imports, NODE);
    await fails("server/src/ssh/api/node.ts", 'import { A } from "../hub/GrantStore";', imports, NODE);
  });

  test("a handler module keeps the side of its file name", async () => {
    await fails("server/src/ssh/api/handlers/hub.ts", 'import { A } from "../../node/SshBroker";', imports, HUB);
    await fails("server/src/ssh/api/handlers/node.ts", 'import { A } from "../../hub/GrantStore";', imports, NODE);
  });

  test("files at depth 3 are checked", async () => {
    await fails("server/src/ssh/hub/stores/X.ts", 'import { A } from "../../node/wiring";', imports, HUB);
    await fails("server/src/ssh/node/deep/x.ts", 'import { A } from "../../hub/GrantStore";', imports, NODE);
  });

  test("the ssh root and the own part pass", async () => {
    await passes("server/src/ssh/hub/x.ts", 'import { A } from "../TargetStore";\nimport { B } from "./GrantStore";');
  });
});

describe("the dependency-injection folder is composition root", () => {
  const FILE = "server/src/dependency-injection/hub.ts";

  test("it imports an api/ file and the driver types, but no platform folder", async () => {
    await passes(FILE, 'import { A } from "../ssh/api/hub";');
    await passes(FILE, 'import type { A } from "../platform/driver";');
    await fails(FILE, 'import { A } from "../platform/linux";', imports, "Only index.ts imports platform/linux");
  });

  test("only the composition root imports it", async () => {
    const ROOT_ONLY = "Only the composition root imports dependency-injection/";

    await fails("server/src/sessions/x.ts", 'import { A } from "../dependency-injection/hub";', imports, ROOT_ONLY);
    await passes("server/src/hubmain.ts", 'import { A } from "./dependency-injection/hub";');
    await passes(FILE, 'import { A } from "./auth";');
  });
});

describe("rules (i) and (j): the platform folders", () => {
  const ENTRY = "Only index.ts imports platform/linux";
  const CROSS = "never import each other";

  test("a composition root file other than the entry points cannot import a platform folder", async () => {
    await fails("server/src/nodemain.ts", 'import { A } from "./platform/linux";', imports, ENTRY);
    await fails("server/src/hubmain.ts", 'import { A } from "./platform/windows";', imports, ENTRY);
    await fails("server/src/app.ts", 'import type { A } from "./platform/linux/index";', imports, ENTRY);
  });

  test("an entry point imports only the index of its own folder", async () => {
    await fails("server/src/index.ts", 'import { A } from "./platform/linux/ssh";', imports, ENTRY);
    await fails("server/src/index.ts", 'import { A } from "./platform/windows";', imports, ENTRY);
    await fails("server/src/index.win.ts", 'import { A } from "./platform/linux";', imports, ENTRY);
    await fails("server/src/index.win.ts", 'import { A } from "./platform/windows/ssh";', imports, ENTRY);
    await passes("server/src/index.ts", 'import { A } from "./platform/linux";');
    await passes("server/src/index.ts", 'import { A } from "./platform/linux/index";');
    await passes("server/src/index.win.ts", 'import { A } from "./platform/windows";');
    await passes("server/src/index.win.ts", 'import { A } from "./platform/windows/index";');
  });

  test("platform/driver is for the composition root and platform/ only", async () => {
    await passes("server/src/nodemain.ts", 'import type { PlatformDriver } from "./platform/driver";');
    await passes("server/src/platform/linux/a.ts", 'import type { PlatformDriver } from "../driver";');
    await fails("server/src/sessions/x.ts", 'import { A } from "../platform/driver";', imports, ENTRY);
    await fails(
      "server/src/sessions/x.ts",
      'import { A } from "../platform/driver";',
      imports,
      "Only the composition root and the files of platform/ import platform/driver",
    );
    await fails("server/src/sessions/x.ts", 'import { A } from "../platform/linux";', imports, ENTRY);
  });

  test("a new folder under platform/ is refused from every file outside it", async () => {
    await fails("server/src/sessions/x.ts", 'import { A } from "../platform/macos";', imports, ENTRY);
    await fails("server/src/index.ts", 'import { A } from "./platform/macos";', imports, ENTRY);
    await fails("server/src/index.ts", 'import { A } from "./platform";', imports, ENTRY);
    await fails("server/src/platform/linux/a.ts", 'import { A } from "../macos";', imports, ENTRY);
    await passes("server/src/platform/linux/a.ts", 'import type { PlatformDriver } from "../driver";');
    await passes("server/src/nodemain.ts", 'import type { PlatformDriver } from "./platform/driver";');
  });

  test("rule (k): a platform folder imports a feature only through its index.ts", async () => {
    await fails("server/src/platform/linux/x.ts", 'import { A } from "../../instances/types";', imports, FEATURE);
    await passes("server/src/platform/linux/x.ts", 'import { A } from "../../instances";');
    await passes("server/src/platform/linux/x.ts", 'import type { A } from "../driver";');
    await passes("server/src/platform/linux/x.ts", 'import { A } from "../../shared/runner";');
  });

  test("a platform folder never imports the other one, and may import its own files", async () => {
    await fails("server/src/platform/linux/a.ts", 'import { A } from "../windows/b";', imports, CROSS);
    await fails("server/src/platform/windows/a.ts", 'import { A } from "../linux";', imports, CROSS);
    await passes("server/src/platform/linux/a.ts", 'import { A } from "./b";');
  });
});

describe("rule (e): class files have the PascalCase name of their class", () => {
  test("a PascalCase file without its class fails", async () => {
    await fails("server/src/ssh/Foo.ts", "export interface Foo { a: number }", names, "must export the class Foo");
    await fails("server/src/ssh/Foo.ts", "export class Bar {}", names, "must export the class Foo");
  });

  test("a second class fails, an error class passes", async () => {
    await fails("server/src/ssh/Foo.ts", "export class Foo {}\nclass Bar {}", names, "second class, Bar");
    await passes("server/src/ssh/Foo.ts", "export class Foo {}\nexport class FooError extends Error {}");
  });

  test("a lowercase file with a class fails, with only an error class it passes", async () => {
    await fails("server/src/ssh/foo.ts", "export class Foo {}", names, "Name the file Foo.ts");
    await fails("server/src/ssh/foo.ts", "class Cursor {}\nexport const a = 1;", names, "Name the file Cursor.ts");
    await passes("server/src/ssh/foo.ts", "export class FooError extends Error {}\nexport const a = 1;");
    await passes("server/src/ssh/foo.ts", "export class Refused extends HttpError {}");
  });
});

describe("rule (f): no generic file or folder names", () => {
  test("helper, util, misc and common fail, with any prefix or suffix", async () => {
    const files = ["helpers", "helper", "utils", "util", "sshutils", "misc-stuff", "common", "Utils", "commonText"];

    for (const name of files) {
      await fails(`server/src/ssh/${name}.ts`, "export const a = 1;", names, `Do not name a file or folder ${name}`);
    }
  });

  test("a folder with such a name fails", async () => {
    await fails("server/src/ssh/utils/keys.ts", "export const a = 1;", names, "Do not name a file or folder utils");
  });

  test("other names, index.ts and declaration files pass", async () => {
    await passes("server/src/ssh/index.ts", 'export { a } from "./grammar";');
    await passes("server/src/ssh/utils.d.ts", "export declare const a: number;");
  });
});

describe("the real eslint.config.js", () => {
  const level = async (file: string, rule: string) => {
    const config = (await real.calculateConfigForFile(join(root, file))) as { rules?: Record<string, unknown[]> };

    return config.rules?.[rule]?.[0];
  };

  test("turns the layout rules and no-cycle on at every depth of server/src", async () => {
    for (const file of [
      "server/src/roles.ts",
      "server/src/ssh/hub/SshService.ts",
      "server/src/ssh/hub/stores/deep/X.ts",
      "server/src/platform/linux/index.ts",
      "server/src/platform/windows/index.ts",
    ]) {
      expect(await level(file, imports)).toBe(2);
      expect(await level(file, names)).toBe(2);
      expect(await level(file, "import-x/no-cycle")).toBe(2);
    }
  });

  test("turns the import rules on for the composition root too, which exempts itself from (a) to (d)", async () => {
    expect(await level("server/src/app.ts", imports)).toBe(2);
    expect(await level("server/src/app.ts", "import-x/no-cycle")).toBe(2);
  });

  test("turns file-names off only for the two listed exceptions", async () => {
    expect(await level("server/src/sessions/PinnedRoot.ts", names)).toBe(0);
    expect(await level("server/src/ssh/node/GrantPlatform.ts", names)).toBe(0);
    expect(await level("server/src/sessions/PinnedRoot.ts", imports)).toBe(2);
  });
});

describe("platform rules (g) and (h) with the real eslint.config.js", () => {
  // Each form that the two rules forbid, once.
  const code = [
    'import path from "node:path";',
    'import { posix, win32 } from "node:path";',
    "",
    "export const platformName = process.platform;",
    "const { platform } = process;",
    "export const separators = [platform, path.posix.sep, path.win32.sep, posix.sep, win32.sep];",
    "",
  ].join("\n");

  const PLATFORM = "Read the platform through shared/HostPlatform.ts or shared/PathRules.ts.";
  const PATH = "Use PathRules.";

  // The broken platform rules, as short names. A parse error fails the test, so an empty list means no error.
  const platformProblems = async (file: string): Promise<string[]> => {
    const [result] = await real.lintText(code, { filePath: join(root, file) });
    const messages = result.messages;

    expect(messages.filter((message) => message.ruleId === null)).toEqual([]);

    return messages
      .filter((message) => message.ruleId === "no-restricted-properties" || message.ruleId === "no-restricted-imports")
      .map((message) => {
        const name = /^'([\w.]+)'/.exec(message.message)?.[1] ?? message.message;
        const text = message.message.endsWith(PLATFORM) || message.message.endsWith(PATH) ? "" : " (other text)";

        return `${message.ruleId === "no-restricted-imports" ? "import " : ""}${name}${text}`;
      })
      .sort();
  };

  const ALL_PATH = ["import posix", "import win32", "path.posix", "path.win32"];
  // process.platform and the destructured { platform } of process.
  const ALL_PLATFORM = ["process.platform", "process.platform"];

  test("a feature file gets an error for each form, at any depth", async () => {
    for (const file of ["server/src/updates/release.ts", "server/src/ssh/node/SshBroker.ts", "server/src/roles.ts"]) {
      expect(await platformProblems(file)).toEqual([...ALL_PATH, ...ALL_PLATFORM].sort());
    }
  });

  test("the messages name HostPlatform and PathRules", async () => {
    const [result] = await real.lintText(code, { filePath: join(root, "server/src/updates/release.ts") });
    const texts = result.messages.map((message) => message.message);

    expect(texts.filter((text) => text.endsWith(PLATFORM))).toHaveLength(2);
    expect(texts.filter((text) => text.endsWith(PATH))).toHaveLength(4);
  });

  test("the composition root and HostPlatform.ts may read process.platform, but not the path families", async () => {
    for (const file of [...ROOT_FILES, "server/src/shared/HostPlatform.ts"]) {
      expect(await platformProblems(file)).toEqual(ALL_PATH);
    }
  });

  test("PathRules.ts may use the path families, but not read process.platform", async () => {
    expect(await platformProblems("server/src/shared/PathRules.ts")).toEqual(ALL_PLATFORM);
  });

  test("platform/windows/ may do both", async () => {
    expect(await platformProblems("server/src/platform/windows/pipe.ts")).toEqual([]);
    expect(await platformProblems("server/src/platform/windows/WinInstances.ts")).toEqual([]);
  });
});

describe("platform rules (g) and (h): other import names and other object names", () => {
  // The forms that the first list of rules missed: os.platform, the platform import of os and process, the path
  // families from the bare path module, and .win32 or .posix on an object that is not named path.
  const code = [
    'import os from "node:os";',
    'import { platform as osPlatform } from "node:os";',
    'import { platform as bareOsPlatform } from "os";',
    'import { platform as processPlatform } from "node:process";',
    'import { platform as bareProcessPlatform } from "process";',
    'import { posix as barePosix, win32 as bareWin32 } from "path";',
    'import nodePath from "node:path";',
    "",
    "export const forms = [",
    "  os.platform(),",
    "  osPlatform(),",
    "  bareOsPlatform(),",
    "  processPlatform,",
    "  bareProcessPlatform,",
    "  barePosix.sep,",
    "  bareWin32.sep,",
    "  nodePath.posix.sep,",
    "  nodePath.win32.sep,",
    "];",
    "",
  ].join("\n");
  const lines = code.split("\n");

  const PLATFORM = "Read the platform through shared/HostPlatform.ts or shared/PathRules.ts.";
  const PATH = "Use PathRules.";
  const RULES = ["no-restricted-properties", "no-restricted-imports", "no-restricted-syntax"];

  // Each problem of the three rules as a short name and the family of its message. no-restricted-syntax has no name in
  // its message, so its name is the code that it reports.
  const platformProblems = async (file: string): Promise<string[]> => {
    const [result] = await real.lintText(code, { filePath: join(root, file) });
    const messages = result.messages;

    expect(messages.filter((message) => message.ruleId === null)).toEqual([]);

    return messages
      .filter((message) => message.ruleId !== null && RULES.includes(message.ruleId))
      .map((message) => {
        const family = message.message.endsWith(PLATFORM)
          ? "platform"
          : message.message.endsWith(PATH)
            ? "path"
            : "other text";

        if (message.ruleId === "no-restricted-syntax") {
          const text = lines[message.line - 1].slice(message.column - 1, (message.endColumn ?? 0) - 1);

          return `member ${text} [${family}]`;
        }

        const name = /^'([\w.]+)'/.exec(message.message)?.[1] ?? message.message;

        return `${message.ruleId === "no-restricted-imports" ? "import " : ""}${name} [${family}]`;
      })
      .sort();
  };

  const PLATFORM_FORMS = [
    "import platform [platform]",
    "import platform [platform]",
    "import platform [platform]",
    "import platform [platform]",
    "os.platform [platform]",
  ];
  const PATH_FORMS = [
    "import posix [path]",
    "import win32 [path]",
    "member nodePath.posix [path]",
    "member nodePath.win32 [path]",
  ];

  test("a feature file gets an error for each form", async () => {
    for (const file of ["server/src/updates/release.ts", "server/src/ssh/node/SshBroker.ts", "server/src/roles.ts"]) {
      expect(await platformProblems(file)).toEqual([...PLATFORM_FORMS, ...PATH_FORMS].sort());
    }
  });

  test("the composition root and HostPlatform.ts may read the platform, but not use the path families", async () => {
    for (const file of [...ROOT_FILES, "server/src/shared/HostPlatform.ts"]) {
      expect(await platformProblems(file)).toEqual(PATH_FORMS);
    }
  });

  test("PathRules.ts may use the path families, but not read the platform", async () => {
    expect(await platformProblems("server/src/shared/PathRules.ts")).toEqual(PLATFORM_FORMS);
  });

  test("platform/windows/ may do both", async () => {
    expect(await platformProblems("server/src/platform/windows/pipe.ts")).toEqual([]);
    expect(await platformProblems("server/src/platform/windows/WinInstances.ts")).toEqual([]);
  });
});

describe("import-x/no-cycle with the real eslint.config.js", () => {
  // Real files, because no-cycle reads the files that a file imports. The folders exist only during these tests.
  const tag = `zzcycle${String(process.pid)}`;
  const one = `server/src/${tag}one`;
  const two = `server/src/${tag}two`;

  const write = (file: string, code: string) => {
    writeFileSync(join(root, file), code);
  };

  // A run that was killed leaves its folders behind. Remove those of processes that no longer run.
  const running = (pid: number) => {
    try {
      process.kill(pid, 0);

      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };

  beforeAll(() => {
    for (const name of readdirSync(join(root, "server/src"))) {
      const pid = /^zzcycle(\d+)(one|two)$/.exec(name)?.[1];

      if (pid !== undefined && !running(Number(pid)))
        rmSync(join(root, "server/src", name), { recursive: true, force: true });
    }

    for (const folder of [one, two]) mkdirSync(join(root, folder), { recursive: true });
    write(`${one}/plainA.ts`, 'import { bb } from "./plainB";\n\nexport const aa = (): number => bb() + 1;\n');
    write(`${one}/plainB.ts`, 'import { aa } from "./plainA";\n\nexport const bb = (): number => aa() - 1;\n');
    write(`${one}/extA.ts`, 'import { dd } from "./extB";\n\nexport const cc = (): number => dd() + 1;\n');
    write(`${one}/extB.ts`, 'import { cc } from "./extA.js";\n\nexport const dd = (): number => cc() - 1;\n');
    write(`${one}/typeA.ts`, 'import type { Tb } from "./typeB";\n\nexport interface Ta {\n  tb?: Tb;\n}\n');
    write(`${one}/typeB.ts`, 'import type { Ta } from "./typeA";\n\nexport interface Tb {\n  ta?: Ta;\n}\n');
    write(`${one}/index.ts`, 'export { ee } from "./barrel";\n');
    write(`${one}/barrel.ts`, `import { ff } from "../${tag}two";\n\nexport const ee = (): number => ff() + 1;\n`);
    write(`${two}/index.ts`, 'export { ff } from "./barrel";\n');
    write(`${two}/barrel.ts`, `import { ee } from "../${tag}one";\n\nexport const ff = (): number => ee() - 1;\n`);
  });

  afterAll(() => {
    for (const folder of [one, two]) rmSync(join(root, folder), { recursive: true, force: true });
  });

  const cycles = async (file: string) => {
    const results = await real.lintFiles([join(root, file)]);

    return results.flatMap((result) => result.messages).filter((message) => message.ruleId === "import-x/no-cycle")
      .length;
  };

  test("a value cycle fails", async () => {
    expect(await cycles(`${one}/plainA.ts`)).toBe(1);
  });

  test("a cycle with a .js specifier for a .ts file fails", async () => {
    expect(await cycles(`${one}/extA.ts`)).toBe(1);
    expect(await cycles(`${one}/extB.ts`)).toBe(1);
  });

  test("a cycle through the index.ts of two features fails", async () => {
    expect(await cycles(`${one}/barrel.ts`)).toBe(1);
  });

  test("a type-only cycle passes", async () => {
    expect(await cycles(`${one}/typeA.ts`)).toBe(0);
  });
});

describe("route handlers", () => {
  const found = async (code: string) => {
    const results = await real.lintText(code, { filePath: join(root, "server/src/app.ts") });

    return results.flatMap((result) => result.messages.filter((entry) => entry.ruleId === "routes/no-inline-handler"));
  };

  test("a handler inside a route registration is an error", async () => {
    const messages = await found(
      'declare const app: { get(path: string, handler: () => 1): void };\napp.get("/x", () => 1);\n',
    );

    expect(messages.map((entry) => entry.severity)).toEqual([2]);
  });

  test("a handler passed by name is accepted", async () => {
    expect(
      await found(
        'declare const app: { get(path: string, handler: () => 1): void };\ndeclare const list: () => 1;\napp.get("/x", list);\n',
      ),
    ).toEqual([]);
  });
});

describe("tests and the real machine builders", () => {
  const RULE = "no-restricted-imports";

  async function restricted(file: string, code: string, rule = RULE): Promise<boolean> {
    const results = await real.lintText(code, { filePath: join(root, file) });

    return results.some((result) => result.messages.some((message) => message.ruleId === rule));
  }

  test("a test cannot load a module with real parts by an import() call", async () => {
    const calls = [
      'export const mod = import("../src/platform/linux");',
      'export const mod = import("../src/platform/windows/wiring");',
      'export const mod = import("../src/ssh");',
      'export const mod = import("../src/ssh/hub/maintenance");',
      'export const mod = import("../src/instances/ghlogin");',
      'export const mod = import("../src/index");',
    ];

    for (const code of calls)
      expect([code, await restricted(TEST_FILE, code, "no-restricted-syntax")]).toEqual([code, true]);
    expect(
      await restricted("cli/test/main.test.ts", 'export const mod = import("../src/wiring");', "no-restricted-syntax"),
    ).toBe(true);
  });

  test("a test can load another module by an import() call", async () => {
    const calls = [
      'export const mod = import("node:fs/promises");',
      'export const mod = import("../src/sessions/files");',
      'export const mod = import("../src/hubmain");',
      'export const mod = import("../src/ssh/hub/SshService");',
    ];

    for (const code of calls)
      expect([code, await restricted(TEST_FILE, code, "no-restricted-syntax")]).toEqual([code, false]);
  });

  const TEST_FILE = "server/test/testdriver.test.ts";

  test("a test cannot import a builder of real parts or a real runner", async () => {
    const imports = [
      'import { linuxDriver } from "../src/platform/linux";',
      'import { windowsDriver } from "../src/platform/windows";',
      'import { createLinuxSsh, linuxSshParts } from "../src/platform/linux/wiring";',
      'import { windowsSshParts } from "../src/platform/windows/wiring";',
      'import { spawnSshdTool } from "../src/platform/linux/LinuxSshdMachine";',
      'import { runScript } from "../src/ssh";',
      'import { bunLoginSpawner } from "../src/instances/ghlogin";',
      'import { runCommand } from "../src/ssh";',
      'import { currentUserSid, sshPipes } from "../src/platform/windows/pipe";',
      'import { runIcacls } from "../src/platform/windows/sshfiles";',
      'import { checkSshClientHere } from "../src/platform/windows/sshclient";',
      'import { createMaintenanceSsh } from "../src/ssh";',
      'import { accountSshConfig } from "../src/platform/linux/wiring";',
      'import { linuxMachine } from "../src/platform/linux";',
      'import { windowsMachine } from "../src/platform/windows";',
      'import { diskFolderIo } from "../src/authentik/blueprintfolder";',
      'import { terminalIo } from "../src/authentik/prompt";',
      'import { windowsUpdateEnv } from "../src/platform/windows/update";',
      'import { unixGrantAgent, unixInstanceAgent, unixSshControl } from "../src/platform/linux/wiring";',
      'import { pipeGrantAgent } from "../src/platform/windows/wiring";',
    ];

    for (const code of imports) expect([code, await restricted(TEST_FILE, code)]).toEqual([code, true]);
  });

  test("a client test cannot import the real environment", async () => {
    expect(await restricted("cli/test/main.test.ts", 'import { terminalEnv } from "../src/index";')).toBe(true);
    expect(await restricted("cli/test/main.test.ts", 'import { clientSshdDropin } from "../src/wiring";')).toBe(true);
    expect(await restricted("cli/test/main.test.ts", 'import { processSudoDeps } from "../src/sudocmd";')).toBe(true);
  });

  test("the test driver can import the Linux driver", async () => {
    expect(await restricted("server/test/testdriver.ts", 'import { linuxDriver } from "../src/platform/linux";')).toBe(
      false,
    );
  });
});
