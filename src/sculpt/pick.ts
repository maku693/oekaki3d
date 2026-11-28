import { displayValue, type Sampler } from "./display.ts";

export interface Ray {
  ox: number; oy: number; oz: number;
  /** Unit direction. */
  dx: number; dy: number; dz: number;
}

export interface Hit {
  x: number; y: number; z: number;
  /** Distance along the ray. */
  t: number;
}

/** Trilinearly interpolated display value at a point in voxel coordinates. */
export function displayAt(sample: Sampler, x: number, y: number, z: number): number {
  const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
  const fx = x - x0, fy = y - y0, fz = z - z0;
  const v = (i: number, j: number, k: number): number => displayValue(sample(x0 + i, y0 + j, z0 + k));
  const c00 = v(0, 0, 0) * (1 - fx) + v(1, 0, 0) * fx;
  const c10 = v(0, 1, 0) * (1 - fx) + v(1, 1, 0) * fx;
  const c01 = v(0, 0, 1) * (1 - fx) + v(1, 0, 1) * fx;
  const c11 = v(0, 1, 1) * (1 - fx) + v(1, 1, 1) * fx;
  return (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz;
}

/**
 * First point where the ray enters material, within the box [min, max] on
 * every axis. Marches in small steps (the field is not a distance field, so
 * larger safe steps are not available), then refines by bisection.
 */
export function pick(sample: Sampler, ray: Ray, min: number, max: number, step = 0.5): Hit | null {
  let t0 = 0, t1 = Infinity;
  const o = [ray.ox, ray.oy, ray.oz], d = [ray.dx, ray.dy, ray.dz];
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-12) {
      if (o[a] < min || o[a] > max) return null;
      continue;
    }
    let ta = (min - o[a]) / d[a], tb = (max - o[a]) / d[a];
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
  }
  if (t0 > t1) return null;

  const valueAt = (t: number): number =>
    displayAt(sample, ray.ox + ray.dx * t, ray.oy + ray.dy * t, ray.oz + ray.dz * t);
  let prev = t0;
  if (valueAt(prev) > 0) return { x: ray.ox + ray.dx * prev, y: ray.oy + ray.dy * prev, z: ray.oz + ray.dz * prev, t: prev };
  for (let t = t0 + step; t <= t1 + step; t += step) {
    if (valueAt(t) > 0) {
      let lo = prev, hi = t;
      for (let i = 0; i < 8; i++) {
        const mid = (lo + hi) / 2;
        if (valueAt(mid) > 0) hi = mid; else lo = mid;
      }
      return { x: ray.ox + ray.dx * hi, y: ray.oy + ray.dy * hi, z: ray.oz + ray.dz * hi, t: hi };
    }
    prev = t;
  }
  return null;
}
