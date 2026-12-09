// Records the README demo against scripts/demo/api.ts and the Vite dev server, then makes the GIF and the MP4.
// scripts/demo/README.md explains the setup. Output: dist/demo/demo.gif and dist/demo/demo.mp4.
import { chromium } from "playwright-core";
import type { Locator, Page } from "playwright-core";
import { mkdirSync, rmSync } from "node:fs";

const BASE = process.env.DEMO_URL ?? "http://localhost:5173";
const OUT = "dist/demo";
const VIEWPORT = { width: 390, height: 844 };

// A tap marker and a caption pill, drawn over the page. Both ignore the pointer.
const OVERLAY = `(() => {
  const style = document.createElement("style");
  style.textContent = \`
    #demo-tap { position: fixed; width: 44px; height: 44px; margin: -22px 0 0 -22px; border-radius: 50%;
      background: rgba(255,255,255,.35); border: 2px solid rgba(255,255,255,.85); pointer-events: none;
      z-index: 2147483647; opacity: 0; transform: scale(.6); transition: opacity .15s, transform .25s; }
    #demo-tap.on { opacity: 1; transform: scale(1); }
    #demo-cap { position: fixed; left: 50%; bottom: 104px; transform: translateX(-50%) translateY(8px);
      padding: 9px 16px; border-radius: 999px; background: rgba(250,250,250,.96); color: #111;
      font: 600 15px/1.25 system-ui, sans-serif; pointer-events: none; z-index: 2147483646; white-space: nowrap;
      opacity: 0; transition: opacity .3s, transform .3s; box-shadow: 0 6px 24px rgba(0,0,0,.45); }
    #demo-cap.top { bottom: auto; top: 14px; }
    #demo-cap.on { opacity: 1; transform: translateX(-50%) translateY(0); }\`;
  const tap = document.createElement("div");
  tap.id = "demo-tap";
  const cap = document.createElement("div");
  cap.id = "demo-cap";
  const add = () => { document.head.appendChild(style); document.body.append(tap, cap); };
  if (document.body) add(); else addEventListener("DOMContentLoaded", add);
  window.__tap = (left, top) => {
    tap.style.left = left + "px"; tap.style.top = top + "px"; tap.classList.add("on");
    setTimeout(() => tap.classList.remove("on"), 380);
  };
  window.__cap = (text, atTop) => {
    if (!text) { cap.classList.remove("on"); return; }
    cap.textContent = text; cap.classList.toggle("top", atTop); cap.classList.add("on");
  };
})();`;

interface DemoWindow {
  __tap(left: number, top: number): void;
  __cap(text: string, atTop: boolean): void;
}

/** The steps of a scene: wait, show a caption, tap an element, scroll. */
function director(page: Page) {
  const wait = (ms: number) => page.waitForTimeout(ms);
  const caption = (text: string, atTop = false) =>
    page.evaluate(
      ([value, top]) => {
        (window as unknown as DemoWindow).__cap(value, top);
      },
      [text, atTop] as const,
    );

  async function tap(locator: Locator, pause = 450) {
    await locator.waitFor({ state: "visible" });
    const box = await locator.boundingBox();

    if (box) {
      const center = [box.x + box.width / 2, box.y + box.height / 2] as const;
      await page.evaluate(([left, top]) => {
        (window as unknown as DemoWindow).__tap(left, top);
      }, center);
    }

    await wait(220);
    await locator.click();
    await wait(pause);
  }

  async function scroll(distance: number, steps: number) {
    for (let step = 0; step < steps; step++) {
      await page.mouse.wheel(0, distance / steps);
      await wait(30);
    }
  }

  return { page, wait, caption, tap, scroll };
}

type Director = ReturnType<typeof director>;

async function sessionList({ wait, caption, scroll }: Director) {
  await caption("Every Claude session, on every machine");
  await wait(1800);
  await scroll(700, 25);
  await wait(900);
  await scroll(-700, 15);
  await wait(500);
  await caption("");
}

async function startInstance({ page, wait, caption, tap }: Director) {
  await tap(page.getByRole("link", { name: "Instances" }).last(), 950);
  await caption("Start one anywhere, from your phone");
  await tap(page.getByRole("button", { name: "+ New" }), 950);
  const dialog = page.locator("[role=dialog]");
  await tap(dialog.getByRole("combobox").first(), 600);
  await tap(page.getByRole("option", { name: "devbox" }), 700);
  await tap(dialog.getByText("mobile-app", { exact: true }), 700);
  await tap(dialog.getByRole("button", { name: /Start here/ }), 900);
  await caption("It runs as a service and survives reboots");
  await wait(2200);
  await caption("");
  const card = page
    .locator("div")
    .filter({ has: page.getByText("mobile-app", { exact: true }) })
    .filter({ has: page.getByRole("link", { name: "Sessions" }) })
    .last();
  await tap(card.getByRole("link", { name: "Sessions" }), 900);
  await caption("Ready in the Claude app");
  await wait(2200);
  await caption("");
}

async function readPlan({ page, wait, caption, tap, scroll }: Director) {
  await tap(page.getByRole("link", { name: "Sessions" }).last(), 900);
  await tap(page.getByText("Add a dark mode toggle to the header").first(), 900);
  await caption("See what Claude changed");
  await wait(1200);
  await tap(page.getByText("dark-mode-plan.md", { exact: true }), 1700);
  await scroll(380, 20);
  await wait(1300);
  await caption("");
  await tap(page.getByRole("link", { name: /Back to touched files/ }), 700);
}

async function allowBlockedCall({ page, wait, caption, tap }: Director) {
  await tap(page.getByRole("tab", { name: /Permissions/ }), 600);
  await tap(page.getByRole("tab", { name: /Blocked/ }), 600);
  await caption("Unblock a stuck session in two taps");
  await wait(1200);
  await caption("");
  await tap(page.getByRole("button", { name: /Allow/ }).first(), 500);
  await caption("Unblock a stuck session in two taps", true);
  await wait(900);
  await tap(page.getByRole("button", { name: "Save" }), 600);
  await caption("The session retries at once", true);
  await wait(1800);
  await tap(page.getByRole("button", { name: "Close" }).last(), 600);
  await caption("");
  await wait(900);
}

async function nodes({ page, wait, caption, tap }: Director) {
  await tap(page.getByRole("button", { name: "Menu" }), 700);
  await tap(page.getByRole("link", { name: "Nodes" }).last(), 600);
  await caption("Linux and Windows nodes, one hub");
  await wait(2600);
}

async function record(): Promise<string> {
  rmSync(`${OUT}/video`, { recursive: true, force: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const context = await browser.newContext({
    viewport: VIEWPORT,
    colorScheme: "dark",
    isMobile: true,
    hasTouch: true,
    recordVideo: { dir: `${OUT}/video`, size: VIEWPORT },
  });
  await context.addInitScript(OVERLAY);
  const page = await context.newPage();
  await page.goto(`${BASE}/sessions`, { waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  const scenes = director(page);

  for (const scene of [sessionList, startInstance, readPlan, allowBlockedCall, nodes]) await scene(scenes);

  await context.close();
  const video = await page.video()?.path();
  await browser.close();
  if (!video) throw new Error("no video was recorded");
  return video;
}

async function ffmpeg(args: string[]) {
  const code = await Bun.spawn(["ffmpeg", "-loglevel", "error", "-y", ...args], {
    stdout: "inherit",
    stderr: "inherit",
  }).exited;
  if (code !== 0) throw new Error(`ffmpeg exited with ${code}`);
}

// The first 0.8 s is the page load. The clip plays 1.2 times faster than the recording.
async function convert(video: string) {
  const gif =
    "setpts=PTS/1.2,fps=10,scale=320:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  await ffmpeg(["-ss", "0.8", "-i", video, "-vf", gif, `${OUT}/demo.gif`]);
  const mp4 = ["-vf", "setpts=PTS/1.2,fps=30,scale=780:-2:flags=lanczos", "-c:v", "libx264", "-pix_fmt", "yuv420p"];
  await ffmpeg(["-ss", "0.8", "-i", video, ...mp4, "-crf", "20", "-movflags", "+faststart", "-an", `${OUT}/demo.mp4`]);
}

mkdirSync(OUT, { recursive: true });
const video = await record();
await convert(video);
console.log(`wrote ${OUT}/demo.gif and ${OUT}/demo.mp4`);
