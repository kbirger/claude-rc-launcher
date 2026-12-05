import { displacementOf, restPosition } from "./displacement";
import type { Pose } from "./motion";
import { LAYERS, type Voxel } from "./sprite";

/** A block of the crab on the canvas: where it is, how big it looks and how far away it is (larger is nearer). */
export type Cube = { voxel: Voxel; posX: number; posY: number; size: number; depth: number };

export type Viewport = { width: number; height: number; cell: number };

/** The farthest a block gets from the centre (half the width plus half the depth), for the shading. */
export const reachOf = (cell: number) => 11 * cell;

/** Turns the blocks of the crab, in one pose, into squares on the canvas with perspective. */
export class Projector {
  private readonly cell: number;
  private readonly originX: number;
  private readonly originY: number;
  // The camera is far enough away that no block, even at the edge of a twirl, gets behind it.
  private readonly distance: number;
  private readonly cosX: number;
  private readonly sinX: number;
  private readonly cosY: number;
  private readonly sinY: number;

  constructor(
    private readonly pose: Pose,
    view: Viewport,
  ) {
    this.cell = view.cell;
    this.originX = view.width / 2;
    this.originY = view.height / 2 - pose.jump * view.cell;
    this.distance = 28 * view.cell;
    this.cosX = Math.cos(pose.ax);
    this.sinX = Math.sin(pose.ax);
    this.cosY = Math.cos(pose.ay);
    this.sinY = Math.sin(pose.ay);
  }

  project(voxel: Voxel): Cube {
    const { cell, pose } = this;
    const rest = restPosition(voxel, cell);
    const move = displacementOf(voxel, pose, cell);
    const offsetX = (rest.posX + move.dx) * pose.sx;
    const offsetY = (rest.posY + move.dy) * pose.sy;
    const z0 = (voxel.layer - (LAYERS - 1) / 2) * cell;
    const rx = this.cosY * offsetX + this.sinY * z0;
    const rz = -this.sinY * offsetX + this.cosY * z0;
    const ry = this.cosX * offsetY - this.sinX * rz;
    const rz2 = this.sinX * offsetY + this.cosX * rz;
    const persp = this.distance / (this.distance - rz2);
    return {
      voxel,
      posX: this.originX + rx * persp,
      posY: this.originY + ry * persp,
      size: cell * 0.945 * persp,
      depth: rz2,
    };
  }
}
