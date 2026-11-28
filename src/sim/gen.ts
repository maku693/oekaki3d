import { MAX_STRENGTH, SUB, WORLD_HALF } from "../core/constants.ts";
import { mirrorStamps } from "../core/mirror.ts";
import { parseOp, type Op } from "../core/op.ts";
import { randInt, type Rng } from "./rng.ts";

export interface StrokeShape {
  /** Strokes start within +-spread voxels of the origin, so they overlap a lot. */
  spread: number;
  maxRadiusVoxels: number;
  maxStamps: number;
}

export const DEFAULT_SHAPE: StrokeShape = { spread: 24, maxRadiusVoxels: 8, maxStamps: 10 };

const LIMIT = WORLD_HALF * SUB - 1;
const clampCoord = (v: number): number => Math.max(-LIMIT, Math.min(LIMIT, v));

/** A random stroke: a random walk of stamps with off-grid Q8 coordinates. */
export function randomOp(rng: Rng, id: string, author: string, shape: StrokeShape = DEFAULT_SHAPE): Op {
  const radius = randInt(rng, SUB, shape.maxRadiusVoxels * SUB);
  const n = randInt(rng, 1, shape.maxStamps);
  const step = Math.max(1, radius >> 1);
  let x = randInt(rng, -shape.spread * SUB, shape.spread * SUB);
  let y = randInt(rng, -shape.spread * SUB, shape.spread * SUB);
  let z = randInt(rng, -shape.spread * SUB, shape.spread * SUB);
  const stamps: number[] = [];
  for (let i = 0; i < n; i++) {
    stamps.push(x, y, z);
    x = clampCoord(x + randInt(rng, -step, step));
    y = clampCoord(y + randInt(rng, -step, step));
    z = clampCoord(z + randInt(rng, -step, step));
  }
  return parseOp({
    tool: "draw",
    id,
    author,
    sign: rng() < 0.6 ? 1 : -1,
    strength: randInt(rng, 64, MAX_STRENGTH),
    radius,
    stamps,
  });
}

export interface ToolMix {
  /** Fraction of strokes that smooth instead of draw. */
  smoothRate: number;
  /** Fraction of strokes mirrored across x = 0. */
  mirrorRate: number;
}

export const DEFAULT_MIX: ToolMix = { smoothRate: 0.3, mirrorRate: 0.2 };

/** A random stroke for sync mode B: draw or smooth, sometimes mirrored. */
export function randomStroke(rng: Rng, id: string, author: string, mix: ToolMix = DEFAULT_MIX, shape: StrokeShape = DEFAULT_SHAPE): Op {
  const op = randomOp(rng, id, author, shape);
  const smooth = rng() < mix.smoothRate;
  const mirror = rng() < mix.mirrorRate;
  return parseOp({
    ...op,
    tool: smooth ? "smooth" : "draw",
    sign: smooth ? 1 : op.sign,
    stamps: mirror ? mirrorStamps(op.stamps) : op.stamps,
  });
}
