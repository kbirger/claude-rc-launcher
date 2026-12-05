// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import UpdateMascotHarness from "./UpdateMascotHarness.svelte";

// These tests pin what the mascot draws, frame by frame, for a set of prop changes. A fake canvas context records
// every call. Each checkpoint is summarised as the number of draw calls, the box that they cover, the colours and a
// hash of all calls with rounded numbers.

const FRAME_MS = 30;
const CANVAS_WIDTH = 240;
const CANVAS_HEIGHT = 180;

type Props = { active: boolean; celebrate: boolean; failed: boolean };
type Step = { props?: Partial<Props>; frames: number };
type Harness = { set: (next: Partial<Props>) => void };

class Recorder {
  calls: string[] = [];
  globalAlpha = 1;
  fillStyle = "";

  private log(name: string, ...numbers: number[]) {
    this.calls.push(`${name} ${numbers.map((value) => value.toFixed(3)).join(" ")}`);
  }

  setTransform(...numbers: number[]) {
    this.log("setTransform", ...numbers);
  }

  clearRect(...numbers: number[]) {
    this.calls = [];
    this.log("clearRect", ...numbers);
  }

  fillRect(...numbers: number[]) {
    this.log(`fillRect alpha=${this.globalAlpha.toFixed(3)} style=${this.fillStyle}`, ...numbers);
  }

  save() {
    this.log("save");
  }

  restore() {
    this.log("restore");
  }

  translate(...numbers: number[]) {
    this.log("translate", ...numbers);
  }

  rotate(...numbers: number[]) {
    this.log("rotate", ...numbers);
  }
}

function hash(text: string): string {
  let value = 2166136261;
  for (let index = 0; index < text.length; index++) value = Math.imul(value ^ text.charCodeAt(index), 16777619);
  return (value >>> 0).toString(16);
}

function summarise(calls: string[]): string {
  const rects = calls.filter((call) => call.startsWith("fillRect"));
  const styles = new Set(rects.map((call) => /style=(.*?) [-\d.]+ [-\d.]+ [-\d.]+ [-\d.]+$/.exec(call)?.[1]));
  const alphas = new Set(rects.map((call) => /alpha=(\S*)/.exec(call)?.[1]));
  const transforms = calls.filter((call) => /^(save|translate|rotate)/.test(call)).length;
  return [
    `calls=${calls.length}`,
    `rects=${rects.length}`,
    `transforms=${transforms}`,
    `styles=${[...styles].sort().join("|")}`,
    `alphaKinds=${alphas.size}`,
    `hash=${hash(calls.join("\n"))}`,
  ].join(" ");
}

let recorder: Recorder;
let frameCallback: FrameRequestCallback | undefined;
let clock = 0;
let randomSeed = 0;
let reduceMotion = false;
let resized: (() => void) | undefined;
const open: Array<() => void> = [];

beforeEach(() => {
  recorder = new Recorder();
  frameCallback = undefined;
  clock = 1000;
  randomSeed = 7;
  reduceMotion = false;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(Math, "random").mockImplementation(() => {
    randomSeed = (randomSeed * 16807) % 2147483647;
    return randomSeed / 2147483647;
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frameCallback = callback;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    frameCallback = undefined;
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: reduceMotion,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));

  const ignore = () => {};

  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe = ignore;
      disconnect = ignore;
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => recorder as never);
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(CANVAS_WIDTH);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(CANVAS_HEIGHT);
});

afterEach(() => {
  for (const helper of open.splice(0)) helper();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function show(): Harness {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(UpdateMascotHarness, { target });
  open.push(() => {
    unmount(mounted);
    target.remove();
  });
  flushSync();
  return mounted;
}

function advance(frames: number) {
  for (let count = 0; count < frames; count++) {
    clock += FRAME_MS;
    frameCallback?.(clock);
  }
}

function run(steps: Step[]): string[] {
  const harness = show();
  return steps.map((step) => {
    if (step.props) harness.set(step.props);
    flushSync();
    advance(step.frames);
    return summarise(recorder.calls);
  });
}

test("a still crab floats facing front for someone who wants less motion", () => {
  reduceMotion = true;
  show();
  expect(summarise(recorder.calls)).toMatchSnapshot();
});

test("a still crab sags when the update failed", () => {
  reduceMotion = true;
  const harness = show();
  harness.set({ failed: true });
  flushSync();
  resized?.();
  expect(summarise(recorder.calls)).toMatchSnapshot();
});

test("an idle crab floats", () => {
  expect(run([{ frames: 1 }, { frames: 10 }, { frames: 40 }])).toMatchSnapshot();
});

test("a crab that fails while idle sags over time", () => {
  expect(run([{ frames: 5 }, { props: { failed: true }, frames: 5 }, { frames: 100 }])).toMatchSnapshot();
});

test("an update bounces the crab and then twirls it", () => {
  const steps = [
    { props: { active: true }, frames: 1 },
    { frames: 10 },
    { frames: 20 },
    { frames: 23 },
    { frames: 2 },
    { frames: 60 },
    { frames: 200 },
  ];
  expect(run(steps)).toMatchSnapshot();
});

test("the crab slows down and settles when the update ends", () => {
  const steps = [
    { props: { active: true }, frames: 80 },
    { frames: 100 },
    { props: { active: false }, frames: 1 },
    { frames: 20 },
    { frames: 20 },
    { frames: 200 },
  ];
  expect(run(steps)).toMatchSnapshot();
});

test("a bounce that is still going when the update ends finishes and returns to float", () => {
  const steps = [{ props: { active: true }, frames: 20 }, { props: { active: false }, frames: 20 }, { frames: 60 }];
  expect(run(steps)).toMatchSnapshot();
});

test("an update that comes back while the crab settles keeps it twirling", () => {
  const steps = [
    { props: { active: true }, frames: 130 },
    { props: { active: false }, frames: 10 },
    { props: { active: true }, frames: 10 },
    { frames: 60 },
  ];
  expect(run(steps)).toMatchSnapshot();
});

test("a finished update makes an idle crab celebrate with confetti", () => {
  const steps = [
    { props: { celebrate: true }, frames: 1 },
    { frames: 10 },
    { frames: 15 },
    { frames: 30 },
    { frames: 30 },
    { frames: 30 },
    { frames: 30 },
  ];
  expect(run(steps)).toMatchSnapshot();
});

test("celebrate that turns on again during a celebration restarts it", () => {
  const steps = [
    { props: { celebrate: true }, frames: 40 },
    { props: { celebrate: false }, frames: 1 },
    { props: { celebrate: true }, frames: 1 },
    { frames: 40 },
  ];
  expect(run(steps)).toMatchSnapshot();
});

test("a celebration waits until the bouncing crab is back to float", () => {
  const steps = [
    { props: { active: true }, frames: 10 },
    { props: { active: false, celebrate: true }, frames: 10 },
    { frames: 50 },
    { frames: 30 },
    { frames: 30 },
  ];
  expect(run(steps)).toMatchSnapshot();
});

test("a celebration waits until the twirling crab has settled", () => {
  const steps = [
    { props: { active: true }, frames: 130 },
    { props: { active: false, celebrate: true }, frames: 1 },
    { frames: 100 },
    { frames: 40 },
    { frames: 40 },
  ];
  expect(run(steps)).toMatchSnapshot();
});

test("a crab that is updating does not celebrate", () => {
  const steps = [{ props: { active: true, celebrate: true }, frames: 40 }];
  expect(run(steps)).toMatchSnapshot();
});

test("a crab that failed stands up when the next update starts", () => {
  const steps = [{ props: { failed: true }, frames: 120 }, { props: { active: true }, frames: 10 }, { frames: 80 }];
  expect(run(steps)).toMatchSnapshot();
});
