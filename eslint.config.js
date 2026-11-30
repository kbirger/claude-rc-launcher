// Backend lint (server, cli, scripts). The web project has its own config in web/eslint.config.js,
// because it needs the Svelte plugins.
//
// Server layout rules (server/CLAUDE.md). They apply to server/src only. The tests and cli/ are exempt.
// - server-layout/imports, in scripts/eslint/serverlayout.js. It resolves each relative import, so the rules hold at
//   any folder depth and for import(), require() and type import("...") too:
//   (a) A feature imports another feature only through its index.ts. shared/ and win/ have no index, so
//       their files are imported directly. The composition root (index.ts, index.win.ts, hubmain.ts,
//       nodemain.ts, app.ts) is exempt. roles.ts, serve.ts and win/ follow the rule.
//   (b) shared/ imports nothing outside shared/.
//   (c) Only the api/ folder of the same feature and the composition root import an api/ file.
//   (d) In ssh/, hub/ and api/hub.ts never import node/, and node/ and api/node.ts never import hub/.
//   (i) Only index.ts imports platform/linux and only index.win.ts imports platform/windows, each through the folder's
//       index.ts. The rest of the composition root (nodemain.ts, hubmain.ts, app.ts) is no longer exempt: it imports
//       platform/driver only. No other file imports platform/driver, except the files of platform/.
//   (j) platform/linux never imports platform/windows, and platform/windows never imports platform/linux.
// - server-layout/file-names, in the same file:
//   (e) A PascalCase file exports a class of that name. Every other class of the file is an *Error class.
//       A lowercase file holds no class other than *Error classes.
//   (f) No file or folder name holds helper, util, misc or common (sshutils.ts and utils/ fail too).
// - import-x/no-cycle: no import cycle of values in server/src. Type-only imports do not count.
//
// Platform rules. They keep the differences between operating systems behind shared/HostPlatform.ts and
// shared/PathRules.ts. server/test/platform-boundary.test.ts checks the other side: index.ts reaches no Windows file.
//   (g) Only the composition root, shared/HostPlatform.ts and win/ read process.platform or os.platform, or import
//       platform from os or process, with or without "node:" (no-restricted-properties and no-restricted-imports).
//   (h) Only shared/PathRules.ts and win/ use path.win32 or path.posix, or import win32 or posix from path or
//       node:path (no-restricted-properties and no-restricted-imports). .win32 and .posix on an object of another
//       name count too (no-restricted-syntax).
// Tests: server/test/eslint-layout.test.ts (it lints with this file, so it fails if a rule or setting goes).
import honoConfig from "@hono/eslint-config";
import stylistic from "@stylistic/eslint-plugin";
import hono from "eslint-plugin-hono";
import prettier from "eslint-plugin-prettier/recommended";
import globals from "globals";
import tseslint from "typescript-eslint";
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
  // files. no-restricted-syntax carries rule (h) only.
  {
    files: ["server/src/**/*.ts"],
    rules: {
      "no-restricted-properties": ["error", ...READ_PLATFORM, ...PATH_FAMILIES],
      "no-restricted-imports": ["error", { paths: [...PLATFORM_IMPORTS, ...PATH_IMPORTS] }],
      "no-restricted-syntax": ["error", OTHER_PATH_FAMILIES],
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
      "no-restricted-syntax": "off",
    },
  },
  // win/ is the Windows code. It runs only on Windows and uses the Windows path rules directly.
  {
    files: ["server/src/win/**/*.ts"],
    rules: { "no-restricted-properties": "off", "no-restricted-imports": "off", "no-restricted-syntax": "off" },
  },
  // Explicit exceptions to the layout rules. Each one names the file and the reason.
  //
  // Exception 1, win/ (rule a): win/ is a platform folder with no index.ts. ssh/node/winwiring.ts and
  // ssh/node/WindowsGrantPlatform.ts import win/ files directly. Only index.win.ts imports winwiring.ts.
  // win/sshclient.ts imports values from ssh/index.ts, and win/pipe.ts and WinSshControl.ts import types from it. So
  // ssh and win depend on each other. This is safe only while ssh/index.ts exports nothing that loads
  // ssh/node/winwiring.ts, ssh/node/WindowsGrantPlatform.ts or a win/ file: that would make a cycle at run time. Never
  // export a Windows wiring file from ssh/index.ts. OPEN_FOLDERS in scripts/eslint/serverlayout.js holds this exception.
  {
    // Exception 2: PinnedRoot.ts holds PinnedFile next to PinnedRoot (rule e). PinnedRoot.ts exports PinnedFile
    // as a type only, so that only PinnedRoot.touchedFile builds one after its checks. A test proves that.
    // A file of its own must export the class as a value, and then any file can build one. That is a design change.
    files: ["server/src/sessions/PinnedRoot.ts"],
    rules: { "server-layout/file-names": "off" },
  },
  {
    // Exception 3:
    // GrantPlatform.ts holds the GrantPlatform interface, the platform seam of the grant code. The Linux and
    // Windows classes implement it in their own files. It has no class, so rule (e) fails. A rename to a
    // lowercase name or a rule for interface files is an owner decision. The file also breaks the rule of
    // server/CLAUDE.md that a file with no class has a lowercase name.
    files: ["server/src/ssh/node/GrantPlatform.ts"],
    rules: { "server-layout/file-names": "off" },
  },
  // The config files are plain JavaScript, outside any tsconfig, so they get no type-aware rules.
  { files: ["**/*.js"], extends: [tseslint.configs.disableTypeChecked] },
  prettier,
);
