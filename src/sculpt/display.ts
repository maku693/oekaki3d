import { BRICK_MASK, BRICK_SHIFT, BRICK_VOLUME } from "../core/constants.ts";
import { brickKey, type Field, type FieldOptions } from "../core/field.ts";

/**
 * Raw accumulator value at which the surface sits. Empty space is 0, so a
 * stroke must push a voxel past ISO to make it solid: stronger strokes grow
 * further out, and repeated strokes build up.
 */
export const ISO = 1 << 18;

/** Raw distance from ISO that maps to display value +-1. */
export const DISPLAY_RANGE = ISO;

/**
 * A: pure addition, order-independent (verified in M0). Values build up
 *    without limit, so carving thick material takes many passes.
 * B: values clamped on write to [0, 2*ISO] (display -1..+1). Responsive
 *    carving, but only correct if every replica applies the same order.
 */
export type SyncMode = "A" | "B";

export function fieldOptionsFor(mode: SyncMode): FieldOptions {
  return mode === "B" ? { clampOnWrite: { min: 0, max: ISO + DISPLAY_RANGE } } : {};
}

/** Clamped display value in [-1, 1]; > 0 is inside the material. */
export function displayValue(raw: number): number {
  const d = (raw - ISO) / DISPLAY_RANGE;
  return d < -1 ? -1 : d > 1 ? 1 : d;
}

/** Raw voxel lookup. */
export type Sampler = (x: number, y: number, z: number) => number;

const EMPTY = new Int32Array(BRICK_VOLUME);

/** Brick lookup with a one-entry cache; most lookups hit the same brick. */
export function brickSampler(getBrick: (key: number) => Int32Array | undefined): Sampler {
  let lastKey = -1;
  let last: Int32Array = EMPTY;
  return (x, y, z) => {
    const key = brickKey(x >> BRICK_SHIFT, y >> BRICK_SHIFT, z >> BRICK_SHIFT);
    if (key !== lastKey) {
      lastKey = key;
      last = getBrick(key) ?? EMPTY;
    }
    return last[((z & BRICK_MASK) << (2 * BRICK_SHIFT)) | ((y & BRICK_MASK) << BRICK_SHIFT) | (x & BRICK_MASK)];
  };
}

export function fieldSampler(field: Field): Sampler {
  return brickSampler((key) => field.bricks.get(key));
}
