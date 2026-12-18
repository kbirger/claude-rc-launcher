# Development

## Build and test

Only [Bun](https://bun.sh) is needed (version pinned in `.bun-version`).

```sh
./install.sh                    # or: bun install && (cd web && bun install)
bun run test                    # server + cli (bun test) and web (vitest)
bun run typecheck               # tsc --noEmit
bun run --cwd web check         # svelte-check
bun run dev                     # backend with watch
bun run --cwd web dev           # Vite dev server for the UI (proxies /api and /auth to :8080)
bun run build                   # web build, embed, bun build --compile -> dist/claude-rc-launcher
```

The sudo helper is a small Go program in `elevate/`. Go builds it, and the Go version is pinned in
`elevate/go.mod`. You only need Go to work on the helper. To check it, run these commands in `elevate/`:

```sh
go vet ./...
go test ./...
golangci-lint run ./...
GOOS=windows go vet ./...
GOOS=windows golangci-lint run ./...
```

The lint needs golangci-lint 2.15.0 or later, because older releases cannot read the Go version of `elevate/go.mod`.
If you use qlty, it has a copy at `~/.qlty/cache/tools/golangci-lint/`. The Windows tests run only on Windows. On
Linux, the two `GOOS=windows` commands check that the Windows files and their tests compile and pass the lint. The CI
`windows` job runs the Windows tests and the lint on Windows. [Sudo helper layout](#sudo-helper-layout) tells where the
code of the helper is.

An end-to-end test checks the whole sudo approval chain. It starts authentik and an Ubuntu node in Docker, runs the
real authentik setup, approves requests in headless Chromium with a virtual passkey, and runs the tickets with the
real helper. It is not part of `bun run test`, and CI does not run it. Run it by hand:

```sh
bun run e2e:sudo
```

Authentik listens on `127.0.0.1:19000`. If that port is busy, set `E2E_AUTHENTIK_PORT` to a free port. It needs Docker,
Go and a Chromium headless shell. [scripts/e2e/README.md](../scripts/e2e/README.md) lists the cases
and the environment variables.

`bun run build` writes the generated file `server/src/web/embedded.ts`. Before the server layout move it was
`server/src/embedded.ts`. The build deletes that old file, and Git and ESLint still ignore it.

CI (`.github/workflows/ci.yml`) runs the typecheck, tests and build on Linux for every push and
pull request. A second job builds the Windows node on Windows and runs `bun run test:win`. If you add a test of
Windows code, add its file to the `test:win` script in `package.json`.

After each build, CI checks the binary with `scripts/ci/binary-markers.ts`. The script looks for the marker strings of
each platform. A Linux binary must hold every Linux marker (`--collect`, `loginctl`) and no Windows marker. A
Windows binary must hold every Windows marker (`reg.exe`, `openssh-ssh-agent`) and no Linux marker. To run the check on
your own machine:

```sh
bun run build && bun scripts/ci/binary-markers.ts linux dist/claude-rc-launcher
bun run build:win && bun scripts/ci/binary-markers.ts windows dist/claude-rc-launcher-win-x64.exe
```

The exit code of the script is one of these:

- 0: the check passes.
- 1: the check finds a problem.
- 2: the arguments are wrong.

The workflows hold no scripts of their own. The steps call the files in `scripts/ci/`, and the jobs install Bun
and the dependencies with the local action `.github/actions/setup-bun`. You can run each script on your own
machine. The release and prune scripts read GitHub through `gh`, so they need a GitHub token or a `gh` login.

The workflows name each outside action by its full commit hash, with the version in a comment. To update an action,
change the hash and the comment together. Each checkout sets `persist-credentials: false`, so no later step can read
the token from the git configuration.

Linux with systemd, or a Windows node, at runtime.

### Code coverage

Code coverage is the share of code lines that the tests run. To measure it on your own machine, run these commands:

```sh
bun run test:coverage
bun scripts/ci/coverage-badge.ts
```

The script writes `coverage/badge.json`, `coverage/lcov.info` with all coverage data, and `coverage/lines.info` with
the line data only. Bun records no branch data, so the server and the CLI show no branches. To make an HTML report, install the `lcov` package and run
`genhtml coverage/lcov.info --branch-coverage --output-directory coverage/html --ignore-errors
inconsistent,inconsistent,category,category`. The last option lets `genhtml` accept the web data of Svelte files.

The number counts the lines of the server, the CLI and the web UI together.
Bun reports only the server and CLI files that a test loads. A file that no test loads does not lower the number.

The `test` job in CI does the same for every push and pull request. The summary page of each run shows the server and CLI test
counts, and a table of line, function and branch coverage. Each run also has the artifact `coverage-report`, a zip
file with the HTML report. On a push to `main`, the job also writes the number and the line data to a public gist, and
the README badge reads that gist. The job needs these two settings of the GitHub
repository:

- The variable `COVERAGE_GIST_ID` holds the ID of the gist.
- The secret `COVERAGE_GIST_TOKEN` holds a personal access token that can write gists. Use a classic token with only
  the `gist` scope.

If one of the two is missing, the job does not update the badge and does not fail.

## Code quality (qlty)

[Qlty](https://docs.qlty.sh/cli/quickstart) scans the code for lint, security and secret problems. Its configuration is in
`.qlty/qlty.toml`. ESLint and Prettier are not part of it, because `bun run lint` runs them.

1. Install the CLI. The command downloads a script from qlty.sh and runs it. The script installs into `~/.qlty` and
   adds that folder to the `PATH` in your shell profile.

   ```sh
   curl https://qlty.sh | sh
   ```

2. Open a new shell.
3. Scan your changes:

   ```sh
   bun run quality
   ```

`bun run quality` compares your branch with `origin/main`. First it shows the new problems. Then it reports code
smells, which are signs of code that is hard to maintain. It reports identical code and similar code. The complexity
smells are off for now. To see all problems in the repository, run `qlty check --all` and `qlty smells --all`.

The `quality` job in CI does the same on each pull request. It fails if the pull request adds a problem. A code smell
does not fail the job. The first run downloads the tools, so it takes some minutes.

On each pull request and each push to `main`, the job also reports on the whole repository. The report is on the
summary page of the run, and the artifact `quality-report` holds the same text as files. Existing problems do not fail
the job. To make the same report on your machine, run `bash scripts/ci/quality-report.sh quality-report`.

Qlty Cloud makes its own analysis through the Qlty GitHub App, without CI. It analyzes `main` and pull requests.

If you change the Go version in `elevate/go.mod`, change it in `.qlty/qlty.toml` too.

## Server layout

The server code in `server/src/` is grouped by feature. The code that runs only on Linux is in
`server/src/platform/linux/`, and the code that runs only on Windows is in `server/src/platform/windows/`. The rules
for folders, file names and imports are in [server/CLAUDE.md](../server/CLAUDE.md). `bun run lint` checks these rules.

## Sudo helper layout

The sudo helper in `elevate/` is one Go module with these packages:

| Package                       | What it holds                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `elevate` (main)              | `main.go`: the modes and request mode. `wiring_linux.go` and `wiring_windows.go`: the parts of each platform. |
| `internal/request`            | The canonical JSON form, the request of each version, its checks, its audit line and the test vectors.        |
| `internal/ticket`             | The ticket checks 1 to 8 of the design, for both request versions.                                            |
| `internal/ticket/tickettest`  | Test helpers that sign tickets. Only tests import it.                                                         |
| `internal/usedstore`          | The store of the used ticket numbers, under a file lock.                                                      |
| `internal/config`             | The config file, its owner check, the admin SIDs, the caller and the fixed paths.                             |
| `internal/approval`           | The run step of both platforms: check, prepare, claim, audit, run.                                            |
| `internal/cli`                | The usage text and the error print of the modes.                                                              |
| `internal/platform/linuxhost` | The Linux run mode, its path rule, its parts and its request builder.                                         |
| `internal/platform/winhost`   | The Windows service, its pipe, its run step, its parts and its request builder.                               |
| `internal/wintest`            | Test helpers that the Windows tests of several packages share. Only tests import it.                          |

These rules hold, and the lint (`elevate/.golangci.yml`) checks them:

- A core package (request, ticket, usedstore, config, approval, cli) never imports `internal/platform`.
- `linuxhost` never imports `winhost`, and `winhost` never imports `linuxhost`.
- Only test files import `tickettest` and `wintest`.
- Only `wiring_linux.go`, `wiring_windows.go` and tests build or name a part that reaches the machine: `LinuxFileSystem`,
  `SyslogAudit`, `StartApproved`, `Win32FileSystem`, `EventLogAudit` and `JobObjectLauncher`.
- The limits are those of the TypeScript lint: complexity 7 (10 in tests), 60 lines for each function (no limit in
  tests), 4 parameters, and names of two characters or more. There is no warning cap, and each `nolint` comment needs
  a reason.

To add a part that reaches the machine, do these steps:

1. Put an interface for the part in the package that uses it. Name the interface for what the code calls.
2. Put the type that implements it in the platform package, `linuxhost` or `winhost`. Export only the type and the
   fields that the wiring sets.
3. Build the type in `wiring_linux.go` or `wiring_windows.go`, and give it to the part that uses it.
4. Add the name of the type to the `forbidigo` pattern in `elevate/.golangci.yml`.
5. In tests, give a fake that implements the interface.

If you move a Go file, also check `server/test/sudo/node/skill.test.ts` and `server/test/authentik/expressions.test.ts`.
They read files of the helper by their paths.

## Android app

`app/` holds the Android approver app, a Kotlin Multiplatform project. The design is in
`docs/superpowers/specs/2026-12-15-android-approver-app-design.md`.

| Module       | What it holds                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `shared`     | The screens (Compose Multiplatform), the logic, and the interfaces of the platform parts in `commonMain`. |
| `androidApp` | The Android application: manifest, activity and network security config.                               |

The platform parts (`DeviceKeys`, `SessionKey`, `PushChannel`, `LoginBrowser`, `SecureStore`) are interfaces in
`commonMain`. The Android side implements them in `androidMain`, and iOS will add its own.

The app logs in through the hub (`auth/HubLoginFlow.kt`, spec `2026-12-16-app-shell-design.md`): a Custom Tab opens
`/auth/app/start`, and the hub sends it back to the app link `io.github.kbirger.clauderc:/login?ticket=...`, which
`MainActivity` hands to `CustomTabLoginBrowser`. `auth/Session.kt` keeps the hub session and the refresh token, signs
an `App-Proof` for each call with the session key (a Keystore key without a prompt, apart from the approval keys), and
renews through `/auth/app/renew` one call at a time.

After login the app is a shell around the hub's web UI (package `shell`). `HubShell` is one full-screen web view that
loads only the hub's own pages; links to other sites open in the system browser. The web UI owns all navigation, and
the app has no screens of its own apart from setup, the vault join and "log in again". The page reaches the app through
the bridge object `ClaudeRcApp` (`WebViewCompat.addWebMessageListener`, given to the hub's origin only).
`shell/BridgeProtocol.kt` holds the messages, and its web side is `web/src/lib/shared/appshell.ts`; change both
together. `ShellBridge` checks the origin and the main frame again, and `AppShellActions` answers: it loads each request
from the hub itself before it shows the approval prompt, and no answer holds a secret or a signature. The web view gets
the hub session as its `session` cookie (`app/WebCookie.kt`) whenever the page asks for `webSession`.

The app decodes the requests that it signs in `shared` (package `request`), and its tests run against the vectors of
the Go helper in `elevate/internal/request/testdata/`. The `generateVectors` Gradle task turns those JSON files into
Kotlin string constants for `commonTest`, so a change to a vector file is a change to the app's tests too. The device
tickets that the app signs (package `sudo`) have the header and claims of `ticketFor` in
`scripts/dev/sudo-device-sign.ts`, and `DeviceTicketTest` holds a ticket of that script as its golden value.

The rest of the project needs only Bun, and `bun run test`, `typecheck` and `lint` do not touch `app/`. To build or
test the app you need JDK 21 and the Android SDK (set `ANDROID_HOME`). Gradle comes from the wrapper:

```sh
cd app
./gradlew check          # unit tests, ktlint, detekt (rules in app/detekt.yml) and Android Lint
./gradlew assembleDebug  # androidApp/build/outputs/apk/debug/androidApp-debug.apk
```

Android Lint checks both modules, and any warning fails `check`. The reports are in
`androidApp/build/reports/lint-results-debug.html` and `shared/build/reports/lint-results-androidMain.html`. Suppress a
finding only where it is on purpose, with the reason next to it (`tools:ignore` in XML, `@SuppressLint` in Kotlin). The
checks for newer dependency versions and for the newest target API are off, because they depend on the day's releases.

The `Android app` workflow (`.github/workflows/app.yml`) runs both when `app/` or the Go request vectors change, and
uploads the debug APK. CI signs it with one test key from the repository secrets `APP_DEBUG_KEYSTORE` (the PKCS12
keystore in base64, key alias `clauderc-debug`) and `APP_DEBUG_KEYSTORE_PASSWORD`, so a new build installs over the last
one and keeps the phone's keys. Keep that key out of the repository: anyone with it can sign an update that reads the
app's data. Without the secrets, for example in a fork, each build gets a new debug key, and you must uninstall the old
build first. From target API 35 the app draws edge to edge: keep screen content inside the safe drawing insets.

The `Release` workflow also builds the release APK with `scripts/ci/build-apk.sh`, signs it with the app's release key,
and publishes it as `claude-rc-app.apk`, inside `SHA256SUMS`. The key comes from the repository secrets
`ANDROID_KEYSTORE` (the PKCS12 keystore in base64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and
`ANDROID_KEY_PASSWORD`. Keep an offline copy of the keystore: a release signed with another key cannot update the app,
and every user would have to uninstall it and set it up again. Without the secrets, the run prints a notice and the
release has no app. A test build skips this step: use the debug APK of the `Android app` workflow instead. The version
name is the release version, and the version code is `major * 1000000 + minor * 1000 + patch`.

## Run from a checkout

To run on Linux or Windows without touching `/etc`, put your `config.toml` and its secret files in `.local-data/` (Git ignores it). Then run `bun run dev:local` (watch mode) or `bun run start:local`. Read [Configuration](configuration.md#run-from-a-checkout).

## Publishing a release (maintainers)

Start the `Release` workflow by hand. It runs only from the `main` branch.

1. Open the Actions tab of the repository, choose `Release`, and select Run workflow. Or run
   `gh workflow run release.yml -f dry_run=true`.
2. Run it with `dry_run` on first. The default is on. The run prints the next version and the release notes in the job
   log and in the job summary. It builds and publishes nothing.
3. Read the version and the notes. If they are right, run the workflow again with `dry_run` off. Or run
   `gh workflow run release.yml -f dry_run=false`.

The real run tests, builds the Linux server binaries, the command-line client, the Windows node binary and its
installer zip, the signed Android APK, adds `SHA256SUMS`, creates the tag, and publishes the release with the notes. `install.ps1` is also
published as a separate asset, because the one-line Windows install
(`irm .../releases/latest/download/install.ps1 | iex`) downloads it by that name.

A version with a hyphen, such as `1.0.0-rc.1`, is published as a pre-release and not as the latest release, so hubs do not offer it as an update.
Use `rc`, `alpha` or `beta` for the pre-release name, such as `1.0.0-beta.2`. Only these names count as a release for git-cliff.
A tag with another pre-release name does not start a new range of commits in the notes. Test build tags never count.

[git-cliff](https://git-cliff.org) works out the version and the notes from the commit messages since the last tag.
The rules are in `cliff.toml`.

- A `feat` commit raises the minor number. A `fix` commit raises the patch number.
- A breaking change (`!` after the type, or `BREAKING CHANGE:` in the message) raises the major number. While the
  version is below 1.0, it raises the minor number.
- If no commit deserves a new version, the run prints "Nothing to release" and stops.
- To choose the version yourself, fill in the `version` input, for example `1.0.0`. A leading `v` is allowed.

The notes list `feat` commits as Features, `fix` as Fixes, and `perf` as Performance. Other commits, and commits with no
type, are listed as Other. The types `docs`, `test`, `chore`, `ci`, `build` and `style` are left out. If nothing is left,
the notes say "No user-visible changes."

### Commit footers

The release notes get a `Breaking changes` section and a `Manual update` section from commit footers. The web UI reads these headings before it offers an update.

- Add a `BREAKING CHANGE:` footer to each breaking commit. Say what broke and list the steps. Add `!` to the title of the pull request.
- Add a `MANUAL-UPDATE:` footer, with the steps, if the web UI must not run the update. The footer name works in any letter case.
- Use `MANUAL-UPDATE-HUB:` for steps on the hub only, and `MANUAL-UPDATE-NODE:` for steps on each node only. Only those machines get a locked button. `MANUAL-UPDATE:` applies to both.
- Write `MANUAL-UPDATE` steps that are complete from start to finish. Include every command, also the final update command.
- You can keep the default squash message, which lists the commit messages. The footer text ends at the next commit in that list.
- Because of that rule, do not put a blank line followed by `* ` in the steps. Use numbered or `-` lists.
- Do not start a line of a footer with `Word: ` or `Word #`. Such a line starts a new footer.

As a fallback, you can push a tag. The same workflow runs, builds, and publishes. The notes for that release come from
the commits since the previous tag:

```sh
git tag v0.1.0 && git push origin v0.1.0
```

## Publishing a test build (maintainers)

A test build is an unreviewed build of any branch. Use it to try a branch on a real node before it is merged.

1. Open the Actions tab of the repository, choose `Release`, and select Run workflow.
2. Choose the branch to build. Set `test_build` on. Leave `version` empty.
3. Run it with `dry_run` on first. The run prints the tag and the notes and builds nothing.
4. Read the tag and the notes. If they are right, run the workflow again with `dry_run` off.

If no commit needs a new version, the test build takes the next patch number. A test build never has the number of a
release that exists already.

The tag looks like `v0.33.1-test.feat.ssh.delegation.5bf4ca1`. It has the next version, the word `test`, the branch name, and
the first seven characters of the commit. The branch name is lower case. Each group of characters that are not letters or digits becomes one dot. The name is cut to 30 characters.
A name with no letters or digits becomes `branch`.
The run stops if the tag exists already. The notes start with a line that says the build is unreviewed. Then they show how to install it and
the commits since the latest release tag.

The build, the tests, and `SHA256SUMS` are the same as for a release. The result is a pre-release and not the latest release.
The update banner and `releases/latest` ignore it, so no hub offers it as an update.

To put a test build on a node, run `claude-rc update --node <id> --release <tag>` from your own computer. On the machine
itself, run `claude-rc node update --release <tag>`. The node then shows its version as `0.33.1 (test build)`.

To delete old test builds, run the `Prune test builds` workflow. It has two inputs: `keep` (default 5) and `dry_run`
(default on). It lists the pre-releases whose tag starts with a version and `-test.`. It keeps the newest ones and deletes the rest
together with their tags. It never touches a release that is not a pre-release. Run it with `dry_run` on first and read the list.

Warning: if the repository is public, everyone can download the binaries of a test build. Do not publish a branch that must stay private.
The notes say that the build is unreviewed. Do not use a test build in production.

## First-run verification checklist

Not yet executed; perform on a Linux host with systemd and Claude installed:

1. Start the binary (or the service) with a real IdP configured.
2. Log in via the IdP.
3. From a phone-width browser, create a folder.
4. Press Start; `systemctl status claude-rc-<id>` is active and the session appears in the Claude
   app under the chosen `--name`.
5. Reboot; the instance returns.
6. Press Stop; the unit file is gone and the process has ended.
7. Try a path escape (`../`) and a symlink pointing out of the root via the UI/API; both are refused.

Multi-host (node + hub):

8. Node: the service starts and logs `node certificate fingerprint sha256:...`.
9. Hub: after pairing, the Nodes page lists the node with the status `ok`; stop the node and it turns offline
   with a reason while `local` keeps working.
10. Start an instance on the node from the UI; `systemctl status claude-rc-<id>` is active on the **node**.
11. `curl` the node directly with a wrong bearer token: 401. A request to the hub with a forged
    `X-authentik-username` (proxy-jwt mode) and no JWT: 401.
12. Replace the node's `node-cert.pem` on the hub with another certificate: the hub reports
    `certificate mismatch`.
