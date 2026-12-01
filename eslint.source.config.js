// The config of `bun run lint:source` (and of CI). It is eslint.config.js, plus a list of test files that still have
// lint problems. Those files are skipped until they are typed. Every other file is linted, the clean test files too.
// `bun run lint` uses eslint.config.js alone, so it shows the skipped problems.
// Remove a path from the list when its files are clean. When the list is empty, delete this file and `lint:source`.
import base from "./eslint.config.js";

export default [
  ...base,
  {
    ignores: [
      "server/test/hosts/api/forward.sessions.test.ts",
      "server/test/hosts/api/forward.test.ts",
      "server/test/hosts/client.download.test.ts",
      "server/test/hosts/nodewatcher.test.ts",
    ],
  },
];
