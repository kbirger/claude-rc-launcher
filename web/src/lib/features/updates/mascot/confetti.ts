import { TAU } from "./motion";

const CONFETTI_COUNT = 34;

type Piece = {
  posX: number;
  posY: number;
  vx: number;
  vy: number;
  rot: number;
  spin: number;
  size: number;
  life: number;
  age: number;
  color: string;
};

/** The confetti in front of the crab: it flies up and out, falls, and fades. */
export class Confetti {
  private pieces: Piece[] = [];

  get count(): number {
    return this.pieces.length;
  }

  /** Sprays a burst of pieces up and to both sides from a point. The pieces take their colours in turn. */
  spawn(cell: number, originX: number, originY: number, colors: string[]) {
    for (let index = 0; index < CONFETTI_COUNT; index++) {
      this.pieces.push(newPiece(cell, originX, originY, colors[index % colors.length]!));
    }
  }

  /** Moves every piece on by `dt` seconds and drops the ones that are too old. */
  step(dt: number, cell: number) {
    for (const piece of this.pieces) {
      piece.age += dt;
      piece.vy += 45 * cell * dt;
      piece.vx *= Math.exp(-1.6 * dt);
      piece.posX += piece.vx * dt;
      piece.posY += piece.vy * dt;
      piece.rot += piece.spin * dt;
    }

    this.pieces = this.pieces.filter((piece) => piece.age < piece.life);
  }

  draw(ctx: CanvasRenderingContext2D) {
    for (const piece of this.pieces) {
      ctx.globalAlpha = Math.min(1, (piece.life - piece.age) / 0.5);
      ctx.fillStyle = piece.color;
      ctx.save();
      ctx.translate(piece.posX, piece.posY);
      ctx.rotate(piece.rot);
      ctx.fillRect(-piece.size / 2, -piece.size / 2, piece.size, piece.size);
      ctx.restore();
    }
  }
}

function newPiece(cell: number, originX: number, originY: number, color: string): Piece {
  const angle = -Math.PI * (0.12 + Math.random() * 0.76); // up and to both sides
  const speed = (10 + Math.random() * 12) * cell;
  return {
    posX: originX + (Math.random() - 0.5) * 6 * cell,
    posY: originY + Math.random() * cell,
    vx: Math.cos(angle) * speed,
    vy: Math.sin(angle) * speed,
    rot: Math.random() * TAU,
    spin: (Math.random() - 0.5) * 14,
    size: cell * (0.4 + Math.random() * 0.45),
    life: 1.6 + Math.random() * 0.8,
    age: 0,
    color,
  };
}
