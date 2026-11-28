import {
  MAX_RADIUS,
  MAX_STAMPS,
  MAX_STRENGTH,
  MIN_RADIUS,
  SUB,
  WORLD_HALF,
} from "./constants.ts";

export type Sign = 1 | -1;

/**
 * draw: adds (sign +1) or removes (sign -1) material. Additive, so it is
 *       valid in both sync modes.
 * smooth: pulls each voxel toward the average of its neighbours. It reads
 *       current values, so the result depends on order: sync mode B only.
 */
export type Tool = "draw" | "smooth";

/**
 * One brush stroke, as sent over the wire. The sender quantizes its input
 * into integer stamps; receivers only rasterize, so only rasterization has
 * to be bit-exact across devices.
 */
export interface Op {
  /** Globally unique; used to apply each op exactly once. */
  readonly id: string;
  readonly author: string;
  readonly tool: Tool;
  /** +1 adds material, -1 removes it. Always +1 for smooth. */
  readonly sign: Sign;
  readonly strength: number;
  /** Q8 fixed point (SUB units per voxel). */
  readonly radius: number;
  /** Flat [x, y, z, x, y, z, ...] stamp centres in Q8 fixed point. */
  readonly stamps: readonly number[];
}

export class OpError extends Error {
  override name = "OpError";
}

const COORD_MIN = -WORLD_HALF * SUB;
const COORD_MAX = WORLD_HALF * SUB - 1;

function isIntIn(v: unknown, lo: number, hi: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
}

/** Validates untrusted input (e.g. from the network) and returns a clean copy. */
export function parseOp(input: unknown): Op {
  if (typeof input !== "object" || input === null) {
    throw new OpError("op must be an object");
  }
  const o = input as Record<string, unknown>;
  if (typeof o.id !== "string" || o.id.length === 0 || o.id.length > 128) {
    throw new OpError("id must be a string of 1-128 chars");
  }
  if (typeof o.author !== "string" || o.author.length === 0 || o.author.length > 64) {
    throw new OpError("author must be a string of 1-64 chars");
  }
  if (o.tool !== "draw" && o.tool !== "smooth") throw new OpError('tool must be "draw" or "smooth"');
  if (o.sign !== 1 && o.sign !== -1) throw new OpError("sign must be 1 or -1");
  if (o.tool === "smooth" && o.sign !== 1) throw new OpError("smooth must have sign 1");
  if (!isIntIn(o.strength, 1, MAX_STRENGTH)) {
    throw new OpError(`strength must be an integer in [1, ${MAX_STRENGTH}]`);
  }
  if (!isIntIn(o.radius, MIN_RADIUS, MAX_RADIUS)) {
    throw new OpError(`radius must be an integer in [${MIN_RADIUS}, ${MAX_RADIUS}]`);
  }
  const s = o.stamps;
  if (!Array.isArray(s) || s.length === 0 || s.length % 3 !== 0 || s.length > MAX_STAMPS * 3) {
    throw new OpError(`stamps must be 1-${MAX_STAMPS} xyz triples`);
  }
  for (const v of s) {
    if (!isIntIn(v, COORD_MIN, COORD_MAX)) {
      throw new OpError("stamp coordinates must be in-world integers");
    }
  }
  return {
    id: o.id,
    author: o.author,
    tool: o.tool,
    sign: o.sign,
    strength: o.strength,
    radius: o.radius,
    stamps: s.slice() as number[],
  };
}

/** The op that exactly cancels `op` (undo). Needs its own fresh id. */
export function inverseOf(op: Op, id: string): Op {
  if (op.tool !== "draw") throw new OpError("only draw ops have an inverse");
  return { ...op, id, sign: op.sign === 1 ? -1 : 1 };
}
