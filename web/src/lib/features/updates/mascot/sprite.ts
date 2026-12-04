// The pixel crab from animation.html as a block of voxels. Each "#" is one pixel of the sprite.
const ROWS = [
  "....########....",
  "....########....",
  "....########....",
  "..############..",
  "..############..",
  "..############..",
  "....########....",
  "....########....",
  "....########....",
  "....#.#..#.#....",
  "....#.#..#.#....",
  "....#.#..#.#....",
];

// The sprite is extruded into a block of this many layers. The eyes are only on the front layer (the last one).
export const LAYERS = 7;

export type Voxel = {
  posX: number;
  posY: number;
  eye: boolean;
  claw: boolean;
  leg: boolean;
  seed: number;
  layer: number;
};

type Cell = Omit<Voxel, "layer">;

const isEye = (row: number, column: number) => row === 1 && (column === 5 || column === 10);
const isClaw = (row: number, column: number) => row >= 3 && row <= 5 && (column < 4 || column > 11);
const isLeg = (row: number) => row >= 9;

function cellAt(row: number, column: number): Cell {
  return {
    posX: column,
    posY: row,
    eye: isEye(row, column),
    claw: isClaw(row, column),
    leg: isLeg(row),
    seed: column * 127.1 + row * 311.7,
  };
}

function buildCells(): Cell[] {
  return ROWS.flatMap((line, row) => [...line].flatMap((char, column) => (char === "#" ? [cellAt(row, column)] : [])));
}

function extrude(cell: Cell): Voxel[] {
  return Array.from({ length: LAYERS }, (_unused, layer) => ({
    ...cell,
    layer,
    eye: cell.eye && layer === LAYERS - 1,
    seed: cell.seed + layer * 17.3,
  }));
}

export const voxels: Voxel[] = buildCells().flatMap(extrude);

/** Which way a claw or leg leans: left of the middle column is -1, right of it is 1. */
export const sideOf = (voxel: Voxel) => (voxel.posX < 8 ? -1 : 1);
