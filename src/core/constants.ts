// Every value that affects the voxel field is an integer. Floating-point
// accumulation would make results depend on application order (rounding),
// which breaks convergence.

/** Fixed-point subdivisions per voxel for stamp coordinates and radii (Q8).
 *  A power of two, so dividing by it is exact in IEEE doubles. */
export const SUB = 256;

export const BRICK_SHIFT = 4;
export const BRICK = 1 << BRICK_SHIFT; // 16 voxels per brick edge
export const BRICK_MASK = BRICK - 1;
export const BRICK_VOLUME = BRICK * BRICK * BRICK;

/** Voxel coordinates live in [-WORLD_HALF, WORLD_HALF). */
export const WORLD_HALF = 2048;
export const BRICK_HALF = WORLD_HALF / BRICK;

export const MIN_RADIUS = SUB / 2;
export const MAX_RADIUS = 64 * SUB;
export const MAX_STRENGTH = 1024;
export const MAX_STAMPS = 4096;

/** Falloff lookup resolution and peak weight. Max |delta| per stamp is
 *  MAX_STRENGTH * FALLOFF_MAX = 2^20. */
export const FALLOFF_STEPS = 1024;
export const FALLOFF_MAX = 1024;
