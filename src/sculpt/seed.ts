import { SUB } from "../core/constants.ts";

/** Canvas sizes the prototype offers, as half the edge in voxels. */
export type CanvasHalf = 64 | 128;

/**
 * The starting ball for a canvas: its surface sits at about 0.44 x half the
 * edge (28 voxels on 128^3, 56.5 on 256^3), so both sizes look alike.
 *
 * One full-strength stamp puts the surface at 0.71 x its radius, and radii
 * stop at 64 voxels, so the 256^3 ball is 27 overlapping stamps: the centre
 * and 26 neighbours 8 voxels out. Its surface stays within a voxel of round.
 */
export function seedStroke(canvasHalf: CanvasHalf): { radius: number; stamps: number[] } {
  if (canvasHalf === 64) return { radius: 40 * SUB, stamps: [0, 0, 0] };
  const stamps = [0, 0, 0];
  for (const x of [-1, 0, 1])
    for (const y of [-1, 0, 1])
      for (const z of [-1, 0, 1]) {
        if (x === 0 && y === 0 && z === 0) continue;
        const k = (8 * SUB) / Math.hypot(x, y, z);
        stamps.push(Math.round(x * k), Math.round(y * k), Math.round(z * k));
      }
  return { radius: 56 * SUB, stamps };
}
