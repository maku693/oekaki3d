import { SUB, WORLD_HALF } from "./constants.ts";

const COORD_MAX = WORLD_HALF * SUB - 1;

/**
 * Stamps for an x-mirrored stroke: each stamp followed by its reflection
 * across the plane x = 0 (voxel centres, Q8). A stamp exactly on the plane
 * is not doubled; stamps near it overlap their reflection, so their effect
 * adds up to nearly twice there.
 */
export function mirrorStamps(stamps: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < stamps.length; i += 3) {
    const x = stamps[i], y = stamps[i + 1], z = stamps[i + 2];
    out.push(x, y, z);
    if (x !== 0) out.push(Math.min(COORD_MAX, -x), y, z);
  }
  return out;
}
