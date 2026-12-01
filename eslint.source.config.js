// The config of `bun run lint:source` (and of CI). It is eslint.config.js, plus a list of test files that still have
// lint problems. Those files are skipped until they are typed. Every other file is linted, the clean test files too.
// `bun run lint` uses eslint.config.js alone, so it shows the skipped problems.
// Remove a path from the list when its files are clean. When the list is empty, delete this file and `lint:source`.
import base from "./eslint.config.js";

export default [
  ...base,
  {
    ignores: [
      "cli/test/**",
      "server/test/auth/**",
      "server/test/config/**",
      "server/test/hosts/**",
      "server/test/instances/**",
      "server/test/platform/**",
      "server/test/push/**",
      "server/test/sessions/**",
      "server/test/shared/**",
      "server/test/ssh/**",
      "server/test/updates/**",
      "server/test/app.cli.test.ts",
      "server/test/app.node.test.ts",
      "server/test/app.releasenotes.test.ts",
      "server/test/app.sessionindex.test.ts",
      "server/test/app.sessionwiring.test.ts",
      "server/test/app.test.ts",
      "server/test/authentik-apps.test.ts",
      "server/test/authentik-fake.ts",
      "server/test/authentik-hubconfig.test.ts",
      "server/test/authentik-setup.test.ts",
      "server/test/binary-markers.test.ts",
      "server/test/e2e.test.ts",
      "server/test/faketimers.ts",
      "server/test/roles.routes.test.ts",
      "server/test/serve.test.ts",
      "server/test/testwin.test.ts",
      "server/test/win-bootstrap.test.ts",
      "server/test/win-launcher.test.ts",
    ],
  },
];
