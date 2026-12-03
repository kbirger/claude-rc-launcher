# Test files of the sudo approval design (2026-12-02)

These files are the throwaway test of `../2026-12-02-sudo-approval-design.md`. They are not product code. Lint ignores this folder.

## Expressions

`expressions/` holds the three authentik expressions that passed every case. Use them as the start of `scripts/authentik/sudo/`.

- `show.py`: the value of the `static` prompt field. It shows the decoded request, with every value escaped.
- `check.py`: the value of the `text` prompt field `sudo_check`. It is a short fingerprint of the nonce that the page showed.
- `validate.py`: the validation policy of the prompt stage. It checks the request and compares the fingerprint. On a mismatch, it marks the flow plan as refused, so that the same page can never approve the swapped request.

The expressions in `harness/setup2.py` are an older version without the refused mark. The files in `expressions/` replace them.

## Harness

`harness/` holds the test setup. Values such as `spike-secret` and `spike-user-pass-1` belong only to the local test stack.

1. Make a `.env` file next to `compose.yml` with `PG_PASS`, `AUTHENTIK_SECRET_KEY`, `AUTHENTIK_BOOTSTRAP_TOKEN`, `AUTHENTIK_BOOTSTRAP_PASSWORD` and `AUTHENTIK_BOOTSTRAP_EMAIL`. Then run `docker compose up -d`. Authentik 2026.8.4 listens on `127.0.0.1:19000`.
2. `setup.py` makes the first layout (flow policy and consent stage). `setup2.py` changes it to the prompt stage layout. Then load the files in `expressions/` into the two prompt fields and the policy.
3. `reset.py` sets the grant type `authorization_code` on the provider and deletes the test user's passkeys. Run it before each run.
4. `run.js` drives headless Chromium with a virtual passkey. It needs `playwright-core`, and its `executablePath` points to a Chromium headless shell on `aihub`. Change it for another machine. The test ran it with `node run.js` by mistake. The project uses only Bun, so the end-to-end script of the build runs with `bun`.

The scripts read `.env` from `/tmp/sudo-spike/local/`. Change the path if you put the stack somewhere else.

## Cases in run.js

- A: a valid request. One passkey assertion, and the ID token holds the nonce. A second exchange of the code fails.
- B: a second request in the same browser session. It needs a new passkey assertion.
- C: a garbage nonce, sent right after A in the same session. This is the regression case for the policy cache.
- D: an expired request.
- E: `prompt=none`.
- F: a command with HTML in it.
- G: two tabs. Tab 1 shows request X, tab 2 starts request Y, and the owner clicks Continue in tab 1, then again.
- H: the swap happens after the prompt submit, while the passkey answer is held back.

Expected: A and B give a code. C, D, E, G (both clicks) and H give no code. F shows the HTML as text.
