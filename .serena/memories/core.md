# claude-rc-launcher core

Web service that runs `claude remote-control` per folder as a systemd unit (Linux) or a managed process (Windows). One binary is hub and node. Hub serves the UI and API, signs users in (OIDC or proxy JWT, roles read/write/admin), and forwards to nodes. Node does the work on its host.

## Source map
- `server/src/` Hono server, grouped by feature. The rules for folders, file names and imports are in `server/CLAUDE.md`. The lint checks them.
  - The composition root is `index.ts` (Linux entry), `index.win.ts` (Windows entry), `nodemain.ts`, `hubmain.ts`, `app.ts` (mounts routers) and `dependency-injection/` (creates and connects the long-lived objects). `roles.ts`, `serve.ts` and `fallbacks.ts` are also at the top.
  - Wiring functions create and start nothing. `shared/Lifecycle.ts` starts and stops the parts. Each takes `replace: Partial<result>` for tests. `server/test/wiring.ts` builds a test node or hub with them.
  - Router files only set context variables and connect paths. Handlers and route middleware are in `api/handlers/`.
  - Each feature folder has an `index.ts` for other features and an `api/` folder for routes.
  - `auth/`: OIDC, proxy JWT, node auth. `config/`: TOML parse and load. `hosts/`: hub forwarding, host registry, node events.
  - `instances/`: instance requests, settings, cloner, naming. `sessions/`: transcripts, names, chains, files, permissions, background sessions.
  - `ssh/`: `hub/` and `node/` parts, provisioner. `updates/`: releases, update records, `Updater` and `DefinitionStatus` types. Also `push/` and `web/` (embedded UI).
  - `shared/` holds code for two or more features. It imports nothing outside `shared/`. Outside `platform/`, only `HostPlatform.ts` and `PathRules.ts` read the platform.
- `server/src/platform/` holds the driver folders.
  - `driver.ts` holds the `PlatformDriver` interface. It holds types only.
  - `linux/index.ts` has `linuxDriver()`: systemd units, the systemd updater, the Linux SSH wiring.
  - `windows/index.ts` has `windowsDriver()`: managed processes, the Windows updater, the Windows SSH wiring.
  - Only `index.ts` imports `platform/linux/`, and only `index.win.ts` imports `platform/windows/`. Each imports the folder through its `index.ts`.
  - The two folders never import each other. A platform folder imports a feature only through its `index.ts`.
  - The Windows node must keep feature parity with the Linux node.
- Each OS folder has `wiring.ts`, which creates the real parts of the machine. Code that touches the machine requires them: no fallback, no `NODE_ENV` test. Tests use `testDriver` and `server/test/fakessh.ts`; the lint refuses test imports of real builders and runners (`eslint.config.js`, `REAL_MACHINE`).
- A new piece that differs by OS: an interface in the feature, one file in each OS folder, a field in `PlatformDriver`.
- `server/test/` tests, `*.test.ts`, plain bun test. They use the same folder layout as `server/src/`.
  - Windows tests end in `.win.test.ts`. The `test:win` script lists them.
  - `platform-boundary.test.ts` walks the imports of both entries.
  - In CI, `scripts/ci/binary-markers.ts linux|windows <binary>` checks the built binaries.
- `cli/src/` the `claude-rc` CLI (`commands.ts`, `hostcmd.ts`, `nodecmd.ts`, `update*.ts`).
- `web/` SvelteKit static app (adapter-static), embedded into the binary by `scripts/gen-embed.ts`.
- `deploy/` systemd unit, `config.example.toml`, `install-binary.sh`. `scripts/authentik-setup.ts` sets up authentik for the hub.
- `docs/superpowers/{specs,plans}/` design and plan per feature, dated filenames.

## Invariants
- The `--config` file is TOML. Hub and node share `config/`. Each entry point passes its platform defaults: `LINUX_CONFIG_DEFAULTS` from `platform/linux/` or `WINDOWS_CONFIG_DEFAULTS` from `platform/windows/`.
- Any node feature needs hub forwarding, a role row (route table test checks this), an audit line, CLI support, web support, and a Windows implementation.
- Instance ids and names contain no spaces.
- Remote Control server behavior and its pitfalls are not in the code: see Serena-external project notes in the user's Claude memory (`remote-control-server-behavior`).

See `mem:tech_stack`, `mem:suggested_commands`, `mem:conventions`, `mem:task_completion`, `mem:web/core`.
