# The README demo

`docs/images/demo.gif` is a recording of the web UI at phone size, against a mock hub. The mock data shows three
machines (homelab, devbox and a Windows gaming-pc), a session with blocked tool calls and a rendered markdown file. No
real machine, identity provider or `claude` is involved.

- `data.ts`: the mock data.
- `api.ts`: the mock hub API on port 8080, with the event streams of the real hub. A start of an instance pushes the
  new instance, and its first session follows 1.5 seconds later.
- `record.ts`: drives Chromium through five scenes with Playwright, draws a tap marker and a caption for each step,
  and makes `dist/demo/demo.gif` (320 px wide) and `dist/demo/demo.mp4` (780 px wide) with ffmpeg.

## Record it again

You need ffmpeg on the `PATH`, and the Chromium and ffmpeg builds of `playwright-core`:

```sh
bunx playwright-core install chromium ffmpeg
```

Then, from the repository root, in three terminals:

```sh
bun scripts/demo/api.ts                 # the mock hub on port 8080
bun run --cwd web dev                   # the Vite dev server on port 5173, which proxies /api to 8080
bun scripts/demo/record.ts              # about 40 seconds
cp dist/demo/demo.gif docs/images/demo.gif
```

Restart `api.ts` before each recording, because the recording starts an instance and saves a rule. `CHROMIUM_PATH`
picks another Chromium binary and `DEMO_URL` another address of the UI.

After a change to the UI, a step can fail to find its button or link. The steps are the functions `sessionList`,
`startInstance`, `readPlan`, `allowBlockedCall` and `nodes` in `record.ts`.
