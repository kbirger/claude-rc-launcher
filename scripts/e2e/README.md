# End-to-end tests

## Sudo approval against authentik

`sudo-authentik.ts` tests the whole sudo approval chain with real parts:

1. It starts authentik 2026.8.4 and an `ubuntu:24.04` node in Docker. The stack is in `sudo-compose.yml`.
2. It runs the real `claude-rc-launcher authentik-setup --sudo --apply` two times. The second run must make no changes. A folder of the script, with the release blueprint, is mounted at `/blueprints/claude-rc` in the authentik containers. That folder is under `/run/crl-e2e-sudo-<id>/`, not under `/tmp`, because the agent refuses a blueprint folder (or a parent) that a user other than root can write. The script must run as root, and it removes the folder at the end.
3. It enrolls a virtual passkey for a test user in headless Chromium.
4. On the node, the real Go helper builds each request with `claude-rc-elevate request`.
5. The test user approves the request on the real authentik page with the passkey.
6. The test gets the ID token with the client secret, as the hub does. Then it runs `sudo -n claude-rc-elevate run <token>` on the node. The command is `id -un`, and it must print `root`.
7. Two cases run the product path of the hub instead. The real `SudoService` makes the link with a PKCE challenge. It finds authentik with discovery and exchanges the code with openid-client, as the hub does. The real node routes and `SudoBroker` take the link and the ticket. The real `claude-rc sudo` command runs the helper and `sudo -n` on the node as the session user.

Run it from the root of the checkout:

```sh
bun run e2e:sudo
```

Each case prints `ok <name>` or `FAIL <name>: <reason>`. If a case fails, the exit code is 1. If the preparation fails, the script prints `FAIL preparation: <reason>` and the exit code is 1. A run takes about two minutes. At the end, the script removes its containers and volumes. It also does this after a failure or Ctrl-C.

### What it needs

- Docker with the Compose plugin. The script uses its own project, `crl-e2e-sudo`. It does not touch other containers. The node container gets `sudo` and `rsyslog` from the Ubuntu package mirror, so it needs internet access.
- Go, to build the helper from `elevate/`.
- A Chromium headless shell for Playwright. The script does not download one. It uses `PLAYWRIGHT_CHROMIUM` if you set it. Otherwise, it uses the newest `chromium_headless_shell-*` folder in `~/.cache/ms-playwright`. The `playwright-core` version in `package.json` matches revision 1255.
- Two free ports on `127.0.0.1`: one for authentik and one for the redirect catcher.

### Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `E2E_AUTHENTIK_PORT` | `19000` | The port of authentik on `127.0.0.1`. |
| `E2E_CALLBACK_PORT` | `8765` | The port of the redirect catcher. The setup uses `http://127.0.0.1:<port>` as the hub address. |
| `PLAYWRIGHT_CHROMIUM` | (none) | The path of a `chrome-headless-shell` executable. |

If a port is busy, the script stops and names the variable to change.

The script makes all secrets at run time. It gives them to Docker in the environment, and it writes none of them into the checkout. Docker publishes authentik on `127.0.0.1` only.

### The cases

- The setup runs again and makes no changes.
- A valid request gives a code with one passkey assertion. The helper accepts the ticket, `id -un` prints `root`, and the audit line is in the syslog.
- The same ticket a second time fails with `ticket: already used`.
- A second request in the same browser session needs a new passkey assertion, and it runs.
- A garbage nonce right after a valid approval gives no code. This is the regression case for the policy cache. It runs only when the second request passed, so a valid approval always comes right before it.
- An expired request gives no code, and the page refuses it after Continue.
- `prompt=none` gives no code.
- A command with `</code><h1>apt update</h1><code>` in it shows as text.
- Two tabs with two requests, and two clicks on Continue in the first tab, give no code. The page says `open a new link`.
- A swap of the request while the passkey answer is held back gives no code. The held answer does not redirect to the hub, and the first tab stays on the authentik page.
- The sudoers check of `claude-rc sudo` (`sudo -n -l claude-rc-elevate run x`) passes for the session user. It fails for a second user who has no sudoers line, and the command then stops with its message before the hub hears of the request.
- The hub path. The link of the hub has `code_challenge_method=S256` and the redirect address of the hub. The captured redirect goes to `service.callback` on another origin, as through a proxy. The code exchange checks the state, the nonce and the PKCE verifier. The node gets the ticket, and `claude-rc sudo -- id -un` prints `root`.
- A request of about 5600 bytes, near the 5632-byte limit, goes through the hub path. The page shows the long argument and its SHA-256, the approval works, and the helper runs `/usr/bin/true` with it.
- `claude-rc sudo --script` goes through the hub path. The page names the script as `argument 3, below` and shows it as numbered lines, with its size and SHA-256. The approved script runs as root.
- The blueprint cases run first. The setup made the blueprint instance, the updater token file (mode 600) and the `[authentik_blueprint]` settings. The view token can read the instance and the stage bindings. It cannot write, and it cannot read the provider. `applyBlueprint` runs in the script, with the real disk and the view token, as the agent would run it. It finds the release file applied, with the `last_applied_hash` of authentik and every field of `expect.json`. A blueprint folder under `/tmp` is refused: the result is `failed`, it names the folder and nothing is written. A release with a changed `show` expression goes into the folder and authentik applies it. The old file is kept. Then the release goes back, so that the approval cases run with the release expressions.
- After the approval cases, the script changes a stage order by hand. `applyBlueprint` reports it and names the repair command. The script then puts the order back.
- Before the cases, the published key at `<issuer>jwks/` must be exactly the one key that the setup printed. The node installer reads that address.

If the valid request fails, the cases after it fail too, because a broken setup also gives "no code".

### When a run fails

After a failure, the script writes the authentik logs to `/tmp/crl-e2e-sudo-authentik.log` before it removes the stack.

Some runs show a loop on the passkey stage. The page sends one passkey answer two times at once. The first answer ends the flow. The second answer puts the page back on the passkey stage, and each later answer fails with `Client data challenge was not expected challenge`. When an approval that must give a code shows this loop, the script tries it one more time. The script prints a `-- retry` line, the case line ends with `(after a retry)`, and the summary counts the retries. A second loop is a failure.

### Differences from a real node

The node gets its files from the script, not from `claude-rc-launcher elevate install`. That installer accepts only an https issuer, and the test authentik uses http. The script makes the text of `elevate.json` and of the sudoers file with the same functions as the installer, `elevateConfigText` and `sudoersText`, and it sets the same owner and modes. The installer checks and the key download are not tested here.

The script does not make the state folder `/var/lib/claude-rc-elevate`. The helper makes it on its first `run`, with mode 700.

The hub path has two short cuts. The hub calls the node routes in process, as it does for its own node, not over HTTP. `claude-rc sudo` talks to the broker directly, not through the control socket. The browser redirect goes to the catcher of the script, not to the hub route `/sudo/callback`, and the script gives the captured address to the service.
