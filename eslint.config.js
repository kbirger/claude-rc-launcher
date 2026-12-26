// Backend lint (server, cli, scripts). The web project has its own config in web/eslint.config.js,
// because it needs the Svelte plugins.
//
// Server layout rules (server/CLAUDE.md). They apply to server/src only. The tests and cli/ are exempt.
// - server-layout/imports, in scripts/eslint/serverlayout.js. It resolves each relative import, so the rules hold at
//   any folder depth and for import(), require() and type import("...") too:
//   (a) A feature imports another feature only through its index.ts. shared/ has no index, so its files are
//       imported directly. The composition root (index.ts, index.win.ts, hubmain.ts, nodemain.ts, app.ts) is
//       exempt. roles.ts and serve.ts follow the rule.
//   (b) shared/ imports nothing outside shared/, except types from shared/contracts/ in the root folder.
//   (c) Only the api/ folder of the same feature and the composition root import an api/ file.
//   (d) In ssh/, hub/ and api/hub.ts never import node/, and node/ and api/node.ts never import hub/.
//   (i) Only index.ts imports platform/linux and only index.win.ts imports platform/windows, each through the folder's
//       index.ts. The rest of the composition root (nodemain.ts, hubmain.ts, app.ts) imports only platform/driver.
//       No other file imports platform/driver, except the files of platform/.
//   (j) platform/linux never imports platform/windows, and platform/windows never imports platform/linux.
//   (k) A platform folder imports a feature only through its index.ts. It can import shared/ files and
//       platform/driver. The rule for (a) checks this, because a file of platform/ counts as a feature there.
// - server-layout/file-names, in the same file:
//   (e) A PascalCase file exports a class of that name. Every other class of the file is an *Error class.
//       A lowercase file holds no class other than *Error classes.
//   (f) No file or folder name holds helper, util, misc or common (sshutils.ts and utils/ fail too).
// - import-x/no-cycle: no import cycle of values in server/src. Type-only imports do not count.
//
// Platform rules. They keep the differences between operating systems behind shared/HostPlatform.ts and
// shared/PathRules.ts. server/test/platform-boundary.test.ts checks the other side: index.ts reaches no Windows file,
// index.win.ts reaches no file under platform/linux/, and neither reaches platform/driver.ts as a value.
//   (g) Only the composition root, shared/HostPlatform.ts and platform/ read process.platform or os.platform, or import
//       platform from os or process, with or without "node:" (no-restricted-properties and no-restricted-imports).
//   (h) Only shared/PathRules.ts and platform/ use path.win32 or path.posix, or import win32 or posix from path or
//       node:path (no-restricted-properties and no-restricted-imports). .win32 and .posix on an object of another
//       name count too (no-restricted-syntax).
// Tests: server/test/eslint-layout.test.ts (it lints with this file, so it fails if a rule or setting goes).
import honoConfig from "@hono/eslint-config";
import stylistic from "@stylistic/eslint-plugin";
import hono from "eslint-plugin-hono";
import prettier from "eslint-plugin-prettier/recommended";
import globals from "globals";
import tseslint from "typescript-eslint";
import routes from "./scripts/eslint/routes.js";
import serverLayout, { COMPOSITION_ROOT } from "./scripts/eslint/serverlayout.js";

const PLATFORM_MESSAGE = "Read the platform through shared/HostPlatform.ts or shared/PathRules.ts.";
const PATH_MESSAGE = "Use PathRules.";
const READ_PLATFORM = ["process", "os"].map((object) => ({ object, property: "platform", message: PLATFORM_MESSAGE }));
const PATH_FAMILIES = ["win32", "posix"].map((property) => ({ object: "path", property, message: PATH_MESSAGE }));
const PLATFORM_IMPORTS = ["node:os", "os", "node:process", "process"].map((name) => ({
  name,
  importNames: ["platform"],
  message: PLATFORM_MESSAGE,
}));
const PATH_IMPORTS = ["node:path", "path"].map((name) => ({
  name,
  importNames: ["win32", "posix"],
  message: PATH_MESSAGE,
}));
// .win32 and .posix on an object that is not named path, for example `import nodePath from "node:path"`. The object
// path is left out here, because no-restricted-properties reports it already.
const OTHER_PATH_FAMILIES = {
  selector: "MemberExpression[computed=false][property.name=/^(win32|posix)$/]:not([object.name='path'])",
  message: PATH_MESSAGE,
};
// A timer or interval without a scheduler runs on the default RxJS scheduler, which the fake timers of a test cannot
// move. Every one in server/src gets a scheduler argument.
const TIMER_WITHOUT_SCHEDULER = {
  selector: "CallExpression[callee.name=/^(timer|interval)$/][arguments.length<2]",
  message: "Pass a scheduler: systemScheduler from shared/TimersScheduler.ts, or one that the caller gives.",
};

// The builders of the parts of the machine and the runners of commands. A test that imports one can reach the
// machine, so tests use testDriver and fake parts. REAL_MACHINE_IMPORT_CALL refuses an import() call of the same modules, because an import()
// call names no import, so the rule cannot check the names.
const REAL_MACHINE = {
  group: [
    "**/platform/linux",
    "**/platform/linux/*",
    "**/platform/windows",
    "**/platform/windows/*",
    "**/ssh",
    "**/ssh/node/commands",
    "**/ssh/hub/maintenance",
    "**/instances/ghlogin",
    "**/authentik/blueprintfolder",
    "**/authentik/prompt",
    "**/src/index",
    "**/src/wiring",
    "**/src/sudocmd",
  ],
  importNames: [
    "linuxDriver",
    "windowsDriver",
    "createLinuxSsh",
    "linuxSshParts",
    "windowsSshParts",
    "linuxProcessReader",
    "windowsProcessReader",
    "linuxSshdDropin",
    "clientSshdDropin",
    "linuxElevateInstaller",
    "linuxHelperUpdate",
    "spawnSshdTool",
    "spawnElevateTool",
    "runScript",
    "bunLoginSpawner",
    "terminalEnv",
    "runCommand",
    "currentUserSid",
    "runIcacls",
    "sshPipes",
    "checkSshClientHere",
    "linuxMachine",
    "windowsMachine",
    "createMaintenanceSsh",
    "diskFolderIo",
    "terminalIo",
    "windowsUpdateEnv",
    "unixGrantAgent",
    "unixSshControl",
    "unixInstanceAgent",
    "accountSshConfig",
    "pipeGrantAgent",
    "processSudoDeps",
  ],
  message: "This reaches the real machine. Use testDriver and fake parts.",
};
// The modules of REAL_MACHINE.group as one pattern. The selector cannot hold a slash, so `\W` and `.` stand for it.
const REAL_MACHINE_MODULES =
  "(^|\\W)(platform.(linux|windows)(.\\w+)?|ssh(.node.commands|.hub.maintenance)?|instances.ghlogin|" +
  "authentik.(blueprintfolder|prompt)|src.(index|wiring|sudocmd))$";
const REAL_MACHINE_IMPORT_CALL = {
  selector: `ImportExpression[source.value=/${REAL_MACHINE_MODULES}/]`,
  message: "An import() call of a module with real parts. Use a static import, so that the lint can check the names.",
};

const importX = honoConfig.find((block) => block.plugins?.["import-x"])?.plugins["import-x"];

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      ".claude/**",
      ".superpowers/**",
      "web/**",
      "server/src/web/embedded.ts",
      "server/src/web/embedded.d.ts",
      // The old path of the generated file (before the server layout move). gen-embed.ts deletes it.
      "server/src/embedded.ts",
      ".local-data/**",
      // The throwaway test harness of a design. It is kept as a reference for the builder and is not product code.
      "docs/superpowers/specs/*-spike/**",
    ],
  },
  ...honoConfig,
  {
    files: ["**/*.ts"],
    languageOptions: {
      globals: { ...globals.node, Bun: "readonly" },
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { hono, "@stylistic": stylistic },
    rules: {
      "id-length": "error",
      "@stylistic/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: "*", next: "block-like" },
        { blankLine: "always", prev: "block-like", next: "*" },
      ],
    },
  },
  {
    files: ["server/src/**/*.ts"],
    plugins: { "server-layout": serverLayout },
    // no-cycle must resolve "./x" to x.ts, or it sees no edge at all. The resolver comes with import-x, which the
    // hono config loads, so it adds no dependency.
    settings: {
      "import-x/extensions": [".ts", ".js"],
      "import-x/resolver-next": [
        importX.createNodeResolver({ extensions: [".ts", ".js", ".json"], extensionAlias: { ".js": [".ts", ".js"] } }),
      ],
    },
    rules: { "server-layout/file-names": "error", "import-x/no-cycle": "error" },
  },
  // The composition root imports what it wires. The imports rule skips (a) to (d) for it by itself and applies (i), (j).
  { files: ["server/src/**/*.ts"], rules: { "server-layout/imports": "error" } },
  // Platform rules (g) and (h). no-restricted-properties and no-restricted-imports carry both, and a later block
  // replaces the options of an earlier one, so each block below lists all the entries that stay restricted for its
  // files. no-restricted-syntax carries rule (h) and the timer rule.
  {
    files: ["server/src/**/*.ts"],
    rules: {
      "no-restricted-properties": ["error", ...READ_PLATFORM, ...PATH_FAMILIES],
      "no-restricted-imports": ["error", { paths: [...PLATFORM_IMPORTS, ...PATH_IMPORTS] }],
      "no-restricted-syntax": ["error", OTHER_PATH_FAMILIES, TIMER_WITHOUT_SCHEDULER],
    },
  },
  // The composition root picks the wiring for the platform, and HostPlatform.ts is the one shared reader of the
  // platform. Both may read the platform. Rule (h) still holds for them.
  {
    files: [...COMPOSITION_ROOT, "server/src/shared/HostPlatform.ts"],
    rules: {
      "no-restricted-properties": ["error", ...PATH_FAMILIES],
      "no-restricted-imports": ["error", { paths: PATH_IMPORTS }],
    },
  },
  // PathRules.ts holds the path rules of both families, so it imports them. Rule (g) still holds for it.
  {
    files: ["server/src/shared/PathRules.ts"],
    rules: {
      "no-restricted-properties": ["error", ...READ_PLATFORM],
      "no-restricted-imports": ["error", { paths: PLATFORM_IMPORTS }],
      "no-restricted-syntax": ["error", TIMER_WITHOUT_SCHEDULER],
    },
  },
  // platform/ holds the code of one operating system each. It may read the platform and use the path families.
  {
    files: ["server/src/platform/**/*.ts"],
    rules: {
      "no-restricted-properties": "off",
      "no-restricted-imports": "off",
      "no-restricted-syntax": ["error", TIMER_WITHOUT_SCHEDULER],
    },
  },
  // A contract of shared/contracts/ holds types only, so every import of one is a type import.
  {
    files: ["server/**/*.ts", "cli/**/*.ts", "scripts/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            // A regex, because a group is a gitignore pattern, where a leading # starts a comment.
            { regex: "^#contracts/", allowTypeImports: true, message: "Import a contract with import type." },
          ],
        },
      ],
    },
  },
  // Route files only delegate. A warning for now: package.json caps the number of warnings.
  {
    files: ["server/src/**/api/**/*.ts", "server/src/app.ts"],
    plugins: { routes },
    rules: { "routes/no-inline-handler": "error" },
  },
  // Explicit exceptions to the layout rules. Each one names the file and the reason.
  //
  {
    // Exception 1: PinnedRoot.ts holds PinnedFile next to PinnedRoot (rule e). PinnedRoot.ts exports PinnedFile
    // as a type only, so that only PinnedRoot.touchedFile builds one after its checks. A test proves that.
    // A file of its own must export the class as a value, and then any file can build one. That is a design change.
    files: ["server/src/sessions/PinnedRoot.ts"],
    rules: { "server-layout/file-names": "off" },
  },
  {
    // Exception 2:
    // GrantPlatform.ts holds the GrantPlatform interface, the platform seam of the grant code. The Linux and
    // Windows classes implement it in their own files. It has no class, so rule (e) fails. A rename to a
    // lowercase name or a rule for interface files is an owner decision. The file also breaks the rule of
    // server/CLAUDE.md that a file with no class has a lowercase name.
    files: ["server/src/ssh/node/GrantPlatform.ts"],
    rules: { "server-layout/file-names": "off" },
  },
  // Size and complexity limits. Code over a limit fails the lint.
  {
    rules: {
      complexity: ["error", { max: 7, variant: "modified" }],
      "max-depth": ["error", 3],
      "max-params": ["error", 4],
      "max-lines-per-function": ["error", { max: 60, skipBlankLines: true, skipComments: true }],
    },
  },
  // Rules of issue #145.
  { rules: { eqeqeq: ["error", "always"] } },
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/class-methods-use-this": [
        "error",
        { ignoreOverrideMethods: true, ignoreClassesThatImplementAnInterface: true },
      ],
    },
  },
  { files: ["**/*.ts"], rules: { "@typescript-eslint/consistent-return": "error" } },
  // The route files of the server have a lower complexity limit.
  { files: ["server/src/**/api/**/*.ts"], rules: { complexity: ["error", { max: 5, variant: "modified" }] } },
  // Tests have a higher complexity limit, and a describe block is long by design. This block must come after the two
  // complexity limits above.
  {
    files: ["**/test/**", "**/*.test.ts", "**/*Harness.svelte"],
    rules: { complexity: ["error", { max: 10, variant: "modified" }], "max-lines-per-function": "off" },
  },
  {
    files: ["server/test/**/*.ts", "cli/test/**/*.ts"],
    // These test the real builders, runners and Windows parts themselves.
    ignores: [
      "server/test/testdriver.ts",
      "server/test/platform/linux/index.test.ts",
      "server/test/instances/ghlogin.test.ts",
      "server/test/platform/windows/pipe.test.ts",
      "server/test/platform/windows/ssh.win.test.ts",
      "server/test/platform/windows/sshclient.test.ts",
      "server/test/platform/windows/sshfiles.test.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", { patterns: [REAL_MACHINE] }],
      "no-restricted-syntax": ["error", REAL_MACHINE_IMPORT_CALL],
    },
  },
  // The config files are plain JavaScript, outside any tsconfig, so they get no type-aware rules.
  { files: ["**/*.js"], extends: [tseslint.configs.disableTypeChecked] },
  prettier,
);
