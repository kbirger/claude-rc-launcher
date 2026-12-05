// Lint rules for the server layout in server/CLAUDE.md. eslint.config.js turns them on for server/src.
//
// - "imports" checks the import rules (a) to (d), (i), (j) and (k). It resolves each relative import against the
//   folder of the file, so the rules hold at any depth and for any spelling of the path ("./../x", "../../src/x").
//   It reads import and export declarations, import(), require(), import x = require() and type import("...").
// - "file-names" checks the names of the files: rules (e) and (f).

import { posix } from "node:path";

const SRC = "server/src";

// The folder of the wiring functions. All files below it are part of the composition root.
const WIRING = "dependency-injection";

// The files of the composition root. Rules (a) to (d) do not apply to them. The platform rules (i) and (j) do.
export const COMPOSITION_ROOT = [
  ...["index", "index.win", "hubmain", "nodemain", "app"].map((name) => `${SRC}/${name}.ts`),
  `${SRC}/${WIRING}/*.ts`,
];

// True for a file of the composition root, given as segments below server/src.
const isRootFile = (fileSegments) =>
  fileSegments[0] === WIRING ||
  (fileSegments.length === 1 && COMPOSITION_ROOT.some((file) => file.endsWith(`/${fileSegments[0]}`)));

// Folders that have no index.ts. A feature imports their files directly.
const OPEN_FOLDERS = new Set(["shared"]);

// The path of a file below server/src as segments, or null for a file outside server/src.
function srcSegments(filename) {
  const path = posix.normalize(filename.replaceAll("\\", "/"));
  const at = path.lastIndexOf(`/${SRC}/`);
  const rest =
    at >= 0 ? path.slice(at + SRC.length + 2) : path.startsWith(`${SRC}/`) ? path.slice(SRC.length + 1) : null;

  return rest === null ? null : rest.split("/");
}

// The import target below server/src, without its extension and without a trailing /index.
function targetSegments(fileSegments, specifier) {
  const target = posix.normalize(posix.join(SRC, ...fileSegments.slice(0, -1), specifier));

  if (!target.startsWith(`${SRC}/`)) return null;
  const parts = target
    .slice(SRC.length + 1)
    .replace(/\.(ts|js|mjs|cjs)$/, "")
    .split("/");

  if (parts.length > 1 && parts.at(-1) === "index") parts.pop();

  return parts;
}

const isSshSide = (name) => name === "hub" || name === "node";

// The part of ssh/ a path belongs to: hub/ and any api/**/hub.ts are the hub, node/ and any api/**/node.ts the node.
function sshPart(segments) {
  if (segments[0] !== "ssh") return null;
  if (isSshSide(segments[1])) return segments[1];
  // The file name decides below api/, also in a subfolder such as api/handlers/.
  const route = segments[1] === "api" ? segments.at(-1)?.replace(/\.ts$/, "") : undefined;

  return isSshSide(route) ? route : null;
}

// The driver folders and the one entry point that may import each of them, through the folder's index.ts.
const PLATFORM_ENTRY = { linux: "index.ts", windows: "index.win.ts" };

const isOsFolder = (name) => name === "linux" || name === "windows";

// The driver folder (linux or windows) that a file below server/src sits in, else null.
const osFolderOf = (fileSegments) =>
  fileSegments[0] === "platform" && isOsFolder(fileSegments[1]) ? fileSegments[1] : null;

// The rules (i) and (j) for an import of platform/linux or platform/windows: only the folder itself and the one entry
// point of that platform may import it, and never the folder of the other platform.
function osFolderProblems(fileSegments, target) {
  const os = target[1];
  const fileOs = osFolderOf(fileSegments);

  if (fileOs === os) return [];
  if (fileOs) return ["platformCross"];

  return fileSegments.length === 1 && fileSegments[0] === PLATFORM_ENTRY[os] && target.length === 2
    ? []
    : ["platformEntry"];
}

// An import of platform/driver.ts: the composition root and the files of platform/ may import it.
const driverProblems = (fileSegments) =>
  isRootFile(fileSegments) || fileSegments[0] === "platform" ? [] : ["platformEntry"];

// Any other target under platform/ fails closed. A new folder needs a rule of its own before a file imports it.
// A file inside that folder may import it.
const otherPlatformProblems = (fileSegments, target) =>
  fileSegments[0] === "platform" && target.length > 1 && fileSegments[1] === target[1] ? [] : ["platformEntry"];

// The rules (i) and (j) for one import: the platform folders and platform/driver.ts. Every other target under platform/
// is refused.
function platformProblems(fileSegments, target) {
  if (isOsFolder(target[1])) return osFolderProblems(fileSegments, target);
  if (target[1] === "driver" && target.length === 2) return driverProblems(fileSegments);

  return otherPlatformProblems(fileSegments, target);
}

// The feature folder of a file, or null for a file at the top of server/src.
const featureOf = (fileSegments) => (fileSegments.length > 1 ? fileSegments[0] : null);

// Another feature is imported only through its index.ts.
const featureProblems = (own, target) =>
  target.length > 1 && target[0] !== own && !OPEN_FOLDERS.has(target[0]) ? ["feature"] : [];

// shared/ imports nothing outside shared/.
const sharedProblems = (own, target) => (own === "shared" && target[0] !== "shared" ? ["shared"] : []);

// Only the api/ folder of the same feature imports an api/ file.
const apiProblems = (fileSegments, target) =>
  target[1] === "api" && !(featureOf(fileSegments) === target[0] && fileSegments[1] === "api") ? ["api"] : [];

// The hub part and the node part of ssh/ never import each other.
function sshPartProblems(fileSegments, target) {
  const from = sshPart(fileSegments);
  const to = sshPart(target);

  if (!from || !to || from === to) return [];

  return [from === "hub" ? "hubToNode" : "nodeToHub"];
}

// The broken rules for one import, as message ids. A file of platform/ counts as a feature named platform here, so the
// feature rule (a) also gives rule (k): a platform folder imports a feature only through its index.ts.
export function importProblems(fileSegments, specifier) {
  if (!specifier.startsWith(".")) return [];
  const target = targetSegments(fileSegments, specifier);

  if (!target) return [];
  if (target[0] === "platform") return platformProblems(fileSegments, target);
  if (isRootFile(fileSegments)) return [];
  if (target[0] === WIRING) return ["wiring"];
  const own = featureOf(fileSegments);

  return [
    ...featureProblems(own, target),
    ...sharedProblems(own, target),
    ...apiProblems(fileSegments, target),
    ...sshPartProblems(fileSegments, target),
  ];
}

// The string of a template without expressions, else null.
function plainTemplate(node) {
  if (node?.type !== "TemplateLiteral" || node.expressions.length > 0) return null;

  return node.quasis[0]?.value.cooked ?? null;
}

// The string of a literal or of a template without expressions, else null.
function staticString(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;

  return plainTemplate(node);
}

const imports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Import rules of server/CLAUDE.md: features, shared/, api/, the hub and node parts of ssh/ and the platform folders.",
    },
    schema: [],
    messages: {
      wiring: "Only the composition root imports dependency-injection/ (server/CLAUDE.md, Imports).",
      feature: "Import another feature only through its index.ts (server/CLAUDE.md, Imports).",
      shared: "shared/ never imports a feature or another file outside shared/ (server/CLAUDE.md, Imports).",
      api: "Only the api/ folder of the same feature and the composition root import an api/ file (server/CLAUDE.md, Imports).",
      hubToNode: "Hub-only code never imports node-only code (server/CLAUDE.md, Imports).",
      nodeToHub: "Node-only code never imports hub-only code (server/CLAUDE.md, Imports).",
      platformEntry:
        "Only index.ts imports platform/linux and only index.win.ts imports platform/windows, each through its index.ts. Only the composition root and the files of platform/ import platform/driver. Any other folder under platform/ is refused until it has a rule (server/CLAUDE.md, Imports).",
      platformCross: "platform/linux and platform/windows never import each other (server/CLAUDE.md, Imports).",
    },
  },
  create(context) {
    const fileSegments = srcSegments(context.filename);

    if (!fileSegments) return {};
    const check = (node, source) => {
      const specifier = staticString(source);

      if (specifier === null) return;
      for (const messageId of importProblems(fileSegments, specifier)) context.report({ node, messageId });
    };

    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => node.source && check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => check(node, node.source),
      TSImportType: (node) => check(node, node.source ?? node.argument?.literal),
      TSExternalModuleReference: (node) => check(node, node.expression),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") check(node, node.arguments[0]);
      },
    };
  },
};

// A generic word anywhere in a folder or file name: helpers.ts, sshutils.ts, misc-stuff.ts or a utils/ folder.
const BANNED = /helper|util|misc|common/i;

// The class extends Error or another *Error class. An error class may sit in a file of another name.
const isErrorClass = (node) => node.superClass?.type === "Identifier" && node.superClass.name.endsWith("Error");

// The top-level class declarations of the file, exported or not.
const topClasses = (program) =>
  program.body.flatMap((statement) => {
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;

    return declaration?.type === "ClassDeclaration" && declaration.id
      ? [{ node: declaration, exported: declaration !== statement }]
      : [];
  });

// A class that is neither an error class nor the class that a PascalCase file is named after.
const needsOwnFile = (node, name, pascal) => !isErrorClass(node) && !(pascal && node.id.name === name);

// Rule (e): a PascalCase file exports its class, and every class but the main class and the error classes has a file
// of its own.
function checkClasses(context, program, file) {
  const name = file.split(".")[0] ?? "";
  const classes = topClasses(program);
  const pascal = /^[A-Z]/.test(name);

  if (pascal && !classes.some((cls) => cls.exported && cls.node.id.name === name)) {
    context.report({ node: program, messageId: "noClass", data: { file, name } });
  }

  // Error classes may sit next to the main class or next to functions. Every other class has a file of its own.
  for (const { node } of classes) {
    if (!needsOwnFile(node, name, pascal)) continue;
    const messageId = pascal ? "secondClass" : "notPascal";

    context.report({ node: node.id, messageId, data: { file, name: node.id.name } });
  }
}

const fileNames = {
  meta: {
    type: "problem",
    docs: { description: "File names of server/CLAUDE.md: PascalCase class files, no generic names." },
    schema: [],
    messages: {
      banned: "Do not name a file or folder {{name}}. Name it for what it does (server/CLAUDE.md, File names).",
      noClass: "{{file}} has a PascalCase name, so it must export the class {{name}} (server/CLAUDE.md, File names).",
      notPascal:
        "{{file}} holds the class {{name}}. Name the file {{name}}.ts, after its class (server/CLAUDE.md, File names).",
      secondClass: "{{file}} holds a second class, {{name}}. Give it a file of its own (server/CLAUDE.md, File names).",
    },
  },
  create(context) {
    const file = context.filename.split(/[\\/]/).pop() ?? "";

    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) return {};

    const segments = srcSegments(context.filename) ?? [file];

    return {
      Program(program) {
        const banned = segments.map((part) => part.replace(/\.ts$/, "")).find((part) => BANNED.test(part));

        if (banned !== undefined) {
          context.report({ node: program, messageId: "banned", data: { name: banned } });

          return;
        }

        checkClasses(context, program, file);
      },
    };
  },
};

export default { meta: { name: "server-layout" }, rules: { imports, "file-names": fileNames } };
