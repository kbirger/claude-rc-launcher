# claude-rc-launcher

Bun server (`server/`), command-line client (`cli/`) and SvelteKit web UI (`web/`). The wire types of the browser streams live in `shared/contracts/`, as type-only files that the three share. Only [Bun](https://bun.sh) is needed. The version is pinned in `.bun-version`. Runtime is Linux with systemd, or a Windows node.

## First task

Before any other work, read the Serena instructions. Call the Serena `initial_instructions` tool. If its schema is deferred, load it with tool search first. The project uses the Serena REPL interface (`agent_interface: REPL` in `.serena/project.yml`).

Area-specific guidance is in `server/CLAUDE.md`, `web/CLAUDE.md` and `.claude/rules/`. Full development notes, including releases, are in `docs/development.md`.

## Commands

- Setup: `./install.sh`. If Bun is missing, it installs Bun. Then it installs the dependencies. Add `--build` to also build.
- Before you finish, run all of these:
  - `bun run test`: server and CLI tests, then the web tests.
  - `bun run typecheck`
  - `bun run lint`
  - `bun run --cwd web check`: svelte-check.
- Go builds the sudo helper in `elevate/`. Run `go vet ./...`, `go test ./...` and `golangci-lint run ./...` (version 2.15.0) in that folder. Run `GOOS=windows go vet ./...` and `GOOS=windows golangci-lint run ./...` too, for the Windows files. Go is not needed for the rest of the project. The layout of the helper is in `docs/development.md#sudo-helper-layout`.
- The Android app in `app/` is a Kotlin Multiplatform project. It needs JDK 21 and the Android SDK, and the commands above do not touch it. When you change it, run `./gradlew check assembleDebug` in `app/`. See `docs/development.md#android-app`.
- Run the app from a checkout: `bun run dev:local` (watch mode) or `bun run start:local`. They read `.local-data/config.toml`, which Git ignores. See `docs/configuration.md#run-from-a-checkout`.
- `bun run dev` and `bun run start` need a real config. `bun run --cwd web dev` starts the Vite dev server for the UI.
- Build:
  - `bun run build` makes `dist/claude-rc-launcher` with the web UI inside.
  - `build:cli` makes the `claude-rc` client. `build:win` makes the Windows node binary.
  - `build:web` alone does not embed the UI in a binary.

## Editing code

- Read and change code with the Read, Edit and Write tools, or with Serena. Do not change code files with `sed`, `awk`, Python or heredocs in Bash. A file tool must open a matching file before the rules in `.claude/rules/` and the guidance in `web/CLAUDE.md` load.
- After you change a `.svelte`, `.svelte.ts` or `.svelte.js` file, run the Svelte autofixer on it. Use the `mcp__svelte__svelte-autofixer` tool, or run `npx @sveltejs/mcp svelte-autofixer <file>` in `web/`. Fix every issue that it reports.
- A Stop hook (`.claude/hooks/svelte-autofix.sh`) runs the autofixer on the Svelte files that the branch changed. If it finds an issue, it blocks the end of the turn once and shows the issue.
- If you give Svelte work to a subagent, use the `svelte:svelte-file-editor` agent type.
- Build the UI from the shadcn-svelte components in `web/src/lib/components/ui/`. Before you build a new UI pattern, find the component that fits with the `shadcn-svelte` MCP. Use `shadcn-svelte-search`, then `shadcn-svelte-get` with `type: "component"`, and `bits-ui-get` for props and events. If the MCP is not available, read `https://shadcn-svelte.com/docs/components/<name>.md`. Add a missing component with `bun run shadcn-svelte add <name>` in `web/`, not by hand.
- Give every variable, parameter and function a name of two characters or more that says what it holds. Do not use one-letter names such as `i`, `e`, `x` or `_`. Write `index`, `error` or `entry` instead. Lint (`id-length`) refuses one-letter names in both configs.
- Lint (`svelte/no-restricted-html-elements` in `web/eslint.config.js`) refuses a plain `button`, `input`, `select`, `textarea` or `dialog` outside `components/ui/`. If a plain element is correct, for example in the `child` snippet of a bits-ui component, add a disable comment with the reason.

## Reviewing code

When you review a change, check these points. The lint finds some of them, but not all.

- The change does not raise a lint limit, set a warning cap above 0, or add an `eslint-disable` without a reason.
- A route file only connects paths to handlers. The handler parses the request, calls one service method and maps the result to a status.
- A function has a complexity of 7 or less (5 in server `api/` files). If a new branch needs more, split the function.
- A new branch, error path or security rule has a test.

## Install and deploy scripts

To install, deploy or set up a service, read `docs/install.md` first. Do not run these scripts on your own initiative. They change the host, and most need root or administrator rights. Ask before you run one.

- `./install.sh [--build]`: dev setup. No root needed. Safe to run.
- `deploy/install-binary.sh [--service [--node]]`: Linux, root. Installs the binary and the systemd unit.
- `install-cli.sh`: end-user installer for the `claude-rc` client. It downloads a release.
- `deploy/windows/install.ps1`: Windows node service. It needs a shell with administrator rights.
- `deploy/windows/claude-rc-launcher-run.ps1`: the service wrapper that WinSW runs. Never run it by hand.

## Releases

The `Release` workflow runs by hand, from `main` only, with `dry_run` on by default. Do not push tags or start it unless asked. See `docs/development.md#publishing-a-release-maintainers`.

## Commit footers

Footers in commit messages control the update buttons of the web UI. See `docs/development.md#commit-footers`.

- A breaking commit has a `BREAKING CHANGE:` footer that says what broke and lists the steps. A breaking pull request also has `!` in its title.
- If the web UI must not run the update, the commit has a `MANUAL-UPDATE:` footer with the steps.
- `MANUAL-UPDATE` steps are complete from start to finish. Include every command, also the final update command. Use `MANUAL-UPDATE-HUB:` for the hub only, `MANUAL-UPDATE-NODE:` for the nodes only, and `MANUAL-UPDATE:` for both.
- The footer text ends at a blank line followed by `* `. Use numbered or `-` lists in the steps.
- Inside a footer, do not start a line with `Word: ` or `Word #`. Such a line starts a new footer.

## Documentation

`docs/` has the details: `install.md`, `configuration.md`, `cli.md`, `multi-host.md`, `authentication.md`, `api.md`, `web-ui.md` and more. If you need to know how something works or is configured, read the matching page there instead of guessing.
