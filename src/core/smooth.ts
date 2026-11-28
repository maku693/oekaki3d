import { FALLOFF } from "./brush.ts";
import { FALLOFF_MAX, FALLOFF_STEPS, MAX_STRENGTH, SUB, WORLD_HALF } from "./constants.ts";
import type { DeltaRecord, Field } from "./field.ts";
import type { Op } from "./op.ts";

/** strength * falloff weight at full effect: 2^20. A power of two. */
const FULL = MAX_STRENGTH * FALLOFF_MAX;

// Scratch buffers reused across stamps. Float64 holds every intermediate
// exactly: a 64x-weighted sum of int32 values stays below 2^38.
let orig = new Float64Array(0);
let tmpA = new Float64Array(0);
let tmpB = new Float64Array(0);

function ensure(n: number): void {
  if (orig.length >= n) return;
  orig = new Float64Array(n);
  tmpA = new Float64Array(n);
  tmpB = new Float64Array(n);
}

/**
 * Smooths every stamp of `op` in order. Each stamp is one Jacobi step: all
 * voxels in the sphere read the field as it was before that stamp, then
 * move toward a 3x3x3 binomial average (weights 1-2-1 per axis, total 64)
 * by strength * falloff / 2^20.
 *
 * Determinism: integers only; the two divisions are by 64 and 2^20 (exact),
 * and the products stay below 2^53. Reads one voxel beyond the brush
 * radius, so the region it depends on is opBounds grown by one voxel.
 */
export function smoothOp(field: Field, op: Op, record?: DeltaRecord): void {
  const r = op.radius;
  const r2 = r * r;
  const s = op.stamps;
  for (let i = 0; i < s.length; i += 3) smoothStamp(field, s[i], s[i + 1], s[i + 2], r, r2, op.strength, record);
}

function smoothStamp(
  field: Field, cx: number, cy: number, cz: number,
  r: number, r2: number, strength: number, record: DeltaRecord | undefined,
): void {
  // Voxel range of the sphere, as in forEachVoxel.
  const x0 = Math.max(-WORLD_HALF, -Math.floor((r - cx) / SUB));
  const x1 = Math.min(WORLD_HALF - 1, Math.floor((cx + r) / SUB));
  const y0 = Math.max(-WORLD_HALF, -Math.floor((r - cy) / SUB));
  const y1 = Math.min(WORLD_HALF - 1, Math.floor((cy + r) / SUB));
  const z0 = Math.max(-WORLD_HALF, -Math.floor((r - cz) / SUB));
  const z1 = Math.min(WORLD_HALF - 1, Math.floor((cz + r) / SUB));
  if (x0 > x1 || y0 > y1 || z0 > z1) return;

  // Gather the range plus a one-voxel margin. Outside the world reads 0.
  const nx = x1 - x0 + 3, ny = y1 - y0 + 3, nz = z1 - z0 + 3;
  const sy = nx, sz = nx * ny;
  ensure(sz * nz);
  for (let k = 0; k < nz; k++) {
    const z = z0 - 1 + k;
    const zIn = z >= -WORLD_HALF && z < WORLD_HALF;
    for (let j = 0; j < ny; j++) {
      const y = y0 - 1 + j;
      const yzIn = zIn && y >= -WORLD_HALF && y < WORLD_HALF;
      const row = k * sz + j * sy;
      for (let n = 0; n < nx; n++) {
        const x = x0 - 1 + n;
        orig[row + n] = yzIn && x >= -WORLD_HALF && x < WORLD_HALF ? field.get(x, y, z) : 0;
      }
    }
  }

  // Separable 1-2-1 passes. Only interior cells are read afterwards.
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++) {
      const row = k * sz + j * sy;
      for (let n = 1; n < nx - 1; n++) {
        const p = row + n;
        tmpA[p] = orig[p - 1] + 2 * orig[p] + orig[p + 1];
      }
    }
  for (let k = 0; k < nz; k++)
    for (let j = 1; j < ny - 1; j++) {
      const row = k * sz + j * sy;
      for (let n = 1; n < nx - 1; n++) {
        const p = row + n;
        tmpB[p] = tmpA[p - sy] + 2 * tmpA[p] + tmpA[p + sy];
      }
    }
  for (let k = 1; k < nz - 1; k++)
    for (let j = 1; j < ny - 1; j++) {
      const row = k * sz + j * sy;
      for (let n = 1; n < nx - 1; n++) {
        const p = row + n;
        tmpA[p] = tmpB[p - sz] + 2 * tmpB[p] + tmpB[p + sz];
      }
    }

  // Move each voxel inside the sphere toward its average.
  for (let z = z0; z <= z1; z++) {
    const dz = z * SUB - cz;
    const dz2 = dz * dz;
    if (dz2 >= r2) continue;
    for (let y = y0; y <= y1; y++) {
      const dy = y * SUB - cy;
      const dyz2 = dy * dy + dz2;
      if (dyz2 >= r2) continue;
      const row = (z - z0 + 1) * sz + (y - y0 + 1) * sy + 1 - x0;
      for (let x = x0; x <= x1; x++) {
        const dx = x * SUB - cx;
        const d2 = dx * dx + dyz2;
        if (d2 >= r2) continue;
        const w = FALLOFF[Math.floor((d2 * FALLOFF_STEPS) / r2)];
        if (w === 0) continue;
        const p = row + x;
        const v = orig[p];
        const target = Math.floor((tmpA[p] + 32) / 64);
        // Truncate toward zero so rounding does not bias the surface inward.
        const delta = Math.trunc(((target - v) * (strength * w)) / FULL);
        if (delta !== 0) field.add(x, y, z, delta, record);
      }
    }
  }
}
