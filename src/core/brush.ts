import { FALLOFF_MAX, FALLOFF_STEPS, SUB, WORLD_HALF } from "./constants.ts";
import type { Op } from "./op.ts";

/**
 * Falloff weight indexed by floor(d^2 / r^2 * FALLOFF_STEPS): (1 - t)^2 with
 * t = d^2 / r^2. Built with integer arithmetic only (the divisor is a power
 * of two), so the table is identical on every engine.
 */
export const FALLOFF: Int32Array = buildFalloff();

function buildFalloff(): Int32Array {
  const table = new Int32Array(FALLOFF_STEPS);
  const n2 = FALLOFF_STEPS * FALLOFF_STEPS;
  for (let i = 0; i < FALLOFF_STEPS; i++) {
    const k = FALLOFF_STEPS - i;
    table[i] = Math.floor((k * k * FALLOFF_MAX) / n2);
  }
  return table;
}

export type VoxelVisitor = (x: number, y: number, z: number, delta: number) => void;

/**
 * Calls `visit` for every voxel an op touches, with its integer delta.
 *
 * Determinism: all operands are integers below 2^53, so +, -, * are exact.
 * The only division with a non-power-of-two divisor (the falloff index) is a
 * single IEEE-754 division, which JavaScript requires to be correctly
 * rounded, so every conforming engine produces the same index.
 */
export function forEachVoxel(op: Op, visit: VoxelVisitor): void {
  const r = op.radius;
  const r2 = r * r;
  const scale = op.sign * op.strength;
  const s = op.stamps;
  for (let i = 0; i < s.length; i += 3) {
    const cx = s[i], cy = s[i + 1], cz = s[i + 2];
    // Voxel v sits at v * SUB. Range is ceil((c - r) / SUB) .. floor((c + r) / SUB).
    const x0 = Math.max(-WORLD_HALF, -Math.floor((r - cx) / SUB));
    const x1 = Math.min(WORLD_HALF - 1, Math.floor((cx + r) / SUB));
    const y0 = Math.max(-WORLD_HALF, -Math.floor((r - cy) / SUB));
    const y1 = Math.min(WORLD_HALF - 1, Math.floor((cy + r) / SUB));
    const z0 = Math.max(-WORLD_HALF, -Math.floor((r - cz) / SUB));
    const z1 = Math.min(WORLD_HALF - 1, Math.floor((cz + r) / SUB));
    for (let z = z0; z <= z1; z++) {
      const dz = z * SUB - cz;
      const dz2 = dz * dz;
      if (dz2 >= r2) continue;
      for (let y = y0; y <= y1; y++) {
        const dy = y * SUB - cy;
        const dyz2 = dy * dy + dz2;
        if (dyz2 >= r2) continue;
        for (let x = x0; x <= x1; x++) {
          const dx = x * SUB - cx;
          const d2 = dx * dx + dyz2;
          if (d2 >= r2) continue;
          const w = FALLOFF[Math.floor((d2 * FALLOFF_STEPS) / r2)];
          if (w !== 0) visit(x, y, z, scale * w);
        }
      }
    }
  }
}
