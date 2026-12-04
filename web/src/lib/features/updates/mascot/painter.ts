import { reachOf, type Cube } from "./projector";
import { LAYERS } from "./sprite";

export type Look = {
  body: string;
  eye: string;
  still: boolean; // a still crab does not flicker
  time: number;
  cell: number;
};

function alphaOf(cube: Cube, look: Look): number {
  if (cube.voxel.eye || look.still) return 1;
  return 0.94 + 0.06 * Math.sin(look.time * 1.2 + cube.voxel.seed);
}

/** 0 for the front layer of a crab that faces front, growing with the distance behind it. */
function farness(cube: Cube, cell: number): number {
  const reach = reachOf(cell);
  return 1 - Math.min(1, Math.max(0, (cube.depth + reach) / (reach + ((LAYERS - 1) / 2) * cell)));
}

function fillCube(ctx: CanvasRenderingContext2D, cube: Cube) {
  ctx.fillRect(cube.posX - cube.size / 2, cube.posY - cube.size / 2, cube.size, cube.size);
}

function paintCube(ctx: CanvasRenderingContext2D, cube: Cube, look: Look) {
  ctx.globalAlpha = alphaOf(cube, look);
  ctx.fillStyle = cube.voxel.eye ? look.eye : look.body;
  fillCube(ctx, cube);
  const far = farness(cube, look.cell);

  if (!cube.voxel.eye && far > 0.02) {
    ctx.globalAlpha = far * 0.45;
    ctx.fillStyle = "#000";
    fillCube(ctx, cube);
  }
}

/** Far blocks first. The farther a block is, the darker it is, so the depth shows. */
export function paintCubes(ctx: CanvasRenderingContext2D, cubes: Cube[], look: Look) {
  const farToNear = [...cubes].sort((left, right) => left.depth - right.depth);
  for (const cube of farToNear) paintCube(ctx, cube, look);
}
