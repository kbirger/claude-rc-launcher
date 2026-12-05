import { DRAG, POWER, type Pose } from "./motion";
import { sideOf, type Voxel } from "./sprite";

/** How far one block moves away from its place in the sprite, in pixels. */
export type Displacement = { dx: number; dy: number };

type Effect = (voxel: Voxel, pose: Pose, cell: number) => Displacement;

const NONE: Displacement = { dx: 0, dy: 0 };
const BODY_CENTER_X = 7.5;
const BODY_CENTER_Y = 5.5;
const LAST_ROW = 11;

/** While it floats the whole body wobbles a little. */
const wobble: Effect = (voxel, pose, cell) => {
  if (pose.phase !== "float") return NONE;
  const { time } = pose;
  const noise =
    Math.sin(time * 1.5 + voxel.seed * 0.11) * 0.5 +
    Math.cos(time * 0.85 + voxel.seed * 0.07) * 0.3 +
    Math.sin(time * 2.2 + voxel.seed * 0.03) * 0.2;
  return {
    dx: noise * 0.1 * POWER * cell * (1 - pose.sag),
    dy: Math.cos(time * 1.3 + voxel.seed * 0.09) * 0.09 * POWER * cell * (1 - pose.sag),
  };
};

/** The body sinks onto the legs (the bottom row stays on the floor), the claws droop and the eyes drop. */
const sagging: Effect = (voxel, pose, cell) => {
  const { sag } = pose;
  if (sag <= 0) return NONE;
  let dy = sag * 0.8 * cell * (voxel.leg ? (LAST_ROW - voxel.posY) / 2 : 1);
  let dx = 0;

  if (voxel.claw) {
    dy += sag * 1.4 * cell;
    dx += sideOf(voxel) * sag * 0.3 * cell;
  }

  if (voxel.eye) dy += sag * 0.9 * cell;
  return { dx, dy };
};

/** The claws and legs flap while the crab bounces. */
const flapping: Effect = (voxel, pose, cell) => {
  if (pose.phase !== "bounce") return NONE;
  let dx = 0;
  if (voxel.claw) dx += sideOf(voxel) * Math.sin(pose.time * 4.1) * 0.16 * POWER * cell;
  if (voxel.leg) dx += Math.sin(pose.time * 5.5 + voxel.posX) * 0.12 * POWER * cell;
  return { dx, dy: 0 };
};

/** The claws go up and wave when the crab celebrates. */
const cheering: Effect = (voxel, pose, cell) => {
  if (pose.raise <= 0 || !voxel.claw) return NONE;
  const side = sideOf(voxel);
  const { raise, time } = pose;
  return {
    dx: side * raise * 0.7 * cell + side * Math.sin(time * 11) * 0.15 * cell * raise,
    dy: -(raise * 3.4 * cell) + Math.sin(time * 13 + side) * 0.3 * cell * raise,
  };
};

/** The claws and legs lag behind a twirl and swing a little. */
const trailing: Effect = (voxel, pose, cell) => {
  if (!pose.spinning || !(voxel.claw || voxel.leg)) return NONE;
  const { posX: baseX, posY: baseY } = restPosition(voxel, cell);
  const lag = DRAG * (voxel.claw ? 1 : 0.85) * pose.velocity * 0.1;
  const swing = pose.time * pose.velocity * 0.8 + voxel.seed * 0.035;
  return {
    dx: (baseY / cell) * lag * cell + Math.sin(swing) * 0.16 * DRAG * cell,
    dy: -((baseX / cell) * lag * cell) + Math.cos(swing) * 0.13 * DRAG * cell,
  };
};

const EFFECTS: Effect[] = [wobble, sagging, flapping, cheering, trailing];

/** Where a block of the crab sits in the sprite, before it moves (pixels from the middle of the body). */
export function restPosition(voxel: Voxel, cell: number): { posX: number; posY: number } {
  return { posX: (voxel.posX - BODY_CENTER_X) * cell, posY: (voxel.posY - BODY_CENTER_Y) * cell };
}

/** The sum of everything that moves one block of the crab in this pose. */
export function displacementOf(voxel: Voxel, pose: Pose, cell: number): Displacement {
  const total = { dx: 0, dy: 0 };

  for (const effect of EFFECTS) {
    const part = effect(voxel, pose, cell);
    total.dx += part.dx;
    total.dy += part.dy;
  }

  return total;
}
