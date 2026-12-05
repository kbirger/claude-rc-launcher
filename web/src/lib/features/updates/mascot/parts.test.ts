import { afterEach, expect, test, vi } from "vitest";
import { Confetti } from "./confetti";
import { displacementOf } from "./displacement";
import { bodyColor, readPalette } from "./palette";
import { type Pose } from "./motion";
import { LAYERS, voxels } from "./sprite";

afterEach(() => vi.restoreAllMocks());

const pose = (change: Partial<Pose> = {}): Pose => ({
  phase: "float",
  time: 1,
  sag: 0,
  velocity: 0,
  jump: 0,
  sx: 1,
  sy: 1,
  ax: 0,
  ay: 0,
  raise: 0,
  spinning: false,
  confettiDue: false,
  ...change,
});

const find = (match: (voxel: (typeof voxels)[number]) => boolean) => voxels.find(match)!;

test("the sprite has 96 pixels, each as a block of layers", () => {
  expect(voxels).toHaveLength(96 * LAYERS);
});

test("only the front layer has eyes", () => {
  const eyes = voxels.filter((voxel) => voxel.eye);
  expect(eyes).toHaveLength(2);
  expect(eyes.every((voxel) => voxel.layer === LAYERS - 1)).toBe(true);
});

test("the sprite has claws and legs", () => {
  expect(voxels.some((voxel) => voxel.claw)).toBe(true);
  expect(voxels.some((voxel) => voxel.leg)).toBe(true);
});

test("a crab that faces front and does nothing does not move", () => {
  const body = find((voxel) => !voxel.claw && !voxel.leg);
  expect(displacementOf(body, pose({ phase: "spin" }), 10)).toEqual({ dx: 0, dy: 0 });
});

test("a sagging crab sinks and its claws droop outward", () => {
  const claw = find((voxel) => voxel.claw && voxel.posX < 8);
  const move = displacementOf(claw, pose({ phase: "spin", sag: 1 }), 10);
  expect(move.dy).toBeGreaterThan(0);
  expect(move.dx).toBeLessThan(0);
});

test("a cheering crab lifts its claws and leaves the body alone", () => {
  const claw = find((voxel) => voxel.claw);
  const body = find((voxel) => !voxel.claw);
  expect(displacementOf(claw, pose({ phase: "celebrate", raise: 1 }), 10).dy).toBeLessThan(0);
  expect(displacementOf(body, pose({ phase: "celebrate", raise: 1 }), 10)).toEqual({ dx: 0, dy: 0 });
});

test("the legs lag behind a twirl, the body does not", () => {
  const leg = find((voxel) => voxel.leg);
  const body = find((voxel) => !voxel.claw && !voxel.leg);
  const twirl = pose({ phase: "spin", spinning: true, velocity: 1 });
  expect(displacementOf(leg, twirl, 10)).not.toEqual({ dx: 0, dy: 0 });
  expect(displacementOf(body, twirl, 10)).toEqual({ dx: 0, dy: 0 });
});

test("a floating crab wobbles", () => {
  expect(displacementOf(voxels[0]!, pose(), 10)).not.toEqual({ dx: 0, dy: 0 });
});

test("confetti sprays 34 pieces, uses the colours in turn and falls out of sight", () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const confetti = new Confetti();
  confetti.spawn(10, 100, 100, ["red", "green"]);
  expect(confetti.count).toBe(34);
  for (let step = 0; step < 100; step++) confetti.step(0.05, 10);
  expect(confetti.count).toBe(0);
});

test("confetti draws each piece rotated", () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const confetti = new Confetti();
  confetti.spawn(10, 100, 100, ["red"]);
  const calls: string[] = [];
  const ctx = {
    globalAlpha: 1,
    fillStyle: "",
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    translate: () => calls.push("translate"),
    rotate: () => calls.push("rotate"),
    fillRect: () => calls.push("fillRect"),
  } as unknown as CanvasRenderingContext2D;
  confetti.draw(ctx);
  expect(calls).toHaveLength(34 * 5);
  expect(ctx.fillStyle).toBe("red");
});

const style = (values: Record<string, string>) =>
  ({ getPropertyValue: (name: string) => values[name] ?? "" }) as unknown as CSSStyleDeclaration;

test("the palette reads the theme and falls back to fixed colours", () => {
  expect(readPalette(style({ "--primary": " blue ", "--ok": "green" }))).toEqual({
    primary: "blue",
    danger: "#c62828",
    eye: "#080808",
    confetti: ["blue", "green", "#e97050", "#e97050"],
  });
});

test("the body fades to the error colour as it sags", () => {
  const palette = readPalette(style({}));
  expect(bodyColor(palette, 0)).toBe("#e97050");
  expect(bodyColor(palette, 0.5)).toBe("color-mix(in srgb, #c62828 50%, #e97050)");
});
