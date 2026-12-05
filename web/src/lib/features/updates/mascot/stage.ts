import { Confetti } from "./confetti";
import { MascotMotion, type MotionInput } from "./motion";
import { bodyColor, readPalette } from "./palette";
import { paintCubes } from "./painter";
import { Projector } from "./projector";
import { voxels } from "./sprite";

/** The canvas that the crab is drawn on, and its 2D context. */
export type DrawTarget = { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D };

type Size = { width: number; height: number; ratio: number };

/** Gives the canvas one pixel per device pixel (at most two) and returns its size in CSS pixels. */
function fitCanvas(canvas: HTMLCanvasElement): Size {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = Math.min(devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);

  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  return { width, height, ratio };
}

/** Draws the pixel crab and its confetti, frame after frame. */
export class MascotStage {
  private readonly motion = new MascotMotion();
  private readonly confetti = new Confetti();

  setActive(now: boolean) {
    this.motion.setActive(now);
  }

  setCelebrate(now: boolean, active: boolean) {
    this.motion.setCelebrate(now, active);
  }

  frame(target: DrawTarget, dt: number, still: boolean, input: MotionInput) {
    const { canvas, ctx } = target;
    const size = fitCanvas(canvas);
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);

    const palette = readPalette(getComputedStyle(canvas));
    // The canvas has room around the crab (1.5 times its size) for the confetti.
    const cell = Math.min(size.width / 30, size.height / 22.5);
    const pose = this.motion.advance(dt, still, input);
    if (pose.confettiDue) this.confetti.spawn(cell, size.width / 2, size.height / 2 - 5 * cell, palette.confetti);

    const projector = new Projector(pose, { width: size.width, height: size.height, cell });
    const look = { body: bodyColor(palette, pose.sag), eye: palette.eye, still, time: pose.time, cell };
    paintCubes(
      ctx,
      voxels.map((voxel) => projector.project(voxel)),
      look,
    );

    this.confetti.step(dt, cell);
    this.confetti.draw(ctx);
    ctx.globalAlpha = 1;
  }
}
