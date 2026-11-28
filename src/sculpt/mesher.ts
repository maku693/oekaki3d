import { BRICK } from "../core/constants.ts";
import { displayValue, type Sampler } from "./display.ts";

export interface BrickMesh {
  /** World (voxel) coordinates. */
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

// Corner c of a cell is offset by (c & 1, c >> 1 & 1, c >> 2 & 1).
const EDGES: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [2, 3], [4, 5], [6, 7], // along x
  [0, 2], [1, 3], [4, 6], [5, 7], // along y
  [0, 4], [1, 5], [2, 6], [3, 7], // along z
];

// Cell-space coordinate i is world coordinate start - 1 + i. Samples are
// read one further on each side for central-difference gradients.
const G = BRICK + 4; // samples per axis: start-2 .. start+BRICK+1
const C = BRICK + 1; // cells per axis:   start-1 .. start+BRICK-1

/**
 * Surface Nets mesh for one 16^3 brick. The brick owns the quads generated
 * by sample points inside it, so neighbouring bricks never duplicate faces;
 * it reads one sample beyond each side to place the shared vertices.
 */
export function meshBrick(sample: Sampler, bx: number, by: number, bz: number): BrickMesh | null {
  const sx = bx * BRICK - 1, sy = by * BRICK - 1, sz = bz * BRICK - 1;

  const vals = new Float32Array(G * G * G);
  let anyIn = false, anyOut = false;
  for (let z = 0, i = 0; z < G; z++) {
    for (let y = 0; y < G; y++) {
      for (let x = 0; x < G; x++, i++) {
        const d = displayValue(sample(sx - 1 + x, sy - 1 + y, sz - 1 + z));
        vals[i] = d;
        if (d > 0) anyIn = true; else anyOut = true;
      }
    }
  }
  if (!anyIn || !anyOut) return null;

  /** Display value at cell-space sample (x, y, z); valid for -1 .. BRICK+2. */
  const at = (x: number, y: number, z: number): number => vals[((z + 1) * G + y + 1) * G + x + 1];
  const grad = new Float32Array(3);
  /** Trilinear blend of central-difference gradients at a point in cell (x, y, z). */
  const gradientAt = (x: number, y: number, z: number, fx: number, fy: number, fz: number): void => {
    grad[0] = grad[1] = grad[2] = 0;
    for (let c = 0; c < 8; c++) {
      const ox = c & 1, oy = (c >> 1) & 1, oz = (c >> 2) & 1;
      const w = (ox ? fx : 1 - fx) * (oy ? fy : 1 - fy) * (oz ? fz : 1 - fz);
      const px = x + ox, py = y + oy, pz = z + oz;
      grad[0] += w * (at(px + 1, py, pz) - at(px - 1, py, pz));
      grad[1] += w * (at(px, py + 1, pz) - at(px, py - 1, pz));
      grad[2] += w * (at(px, py, pz + 1) - at(px, py, pz - 1));
    }
  };
  const cellIndex = new Int32Array(C * C * C).fill(-1);
  const positions: number[] = [];
  const normals: number[] = [];
  const corner = new Float32Array(8);

  for (let z = 0; z < C; z++) {
    for (let y = 0; y < C; y++) {
      for (let x = 0; x < C; x++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const v = at(x + (c & 1), y + ((c >> 1) & 1), z + ((c >> 2) & 1));
          corner[c] = v;
          if (v > 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;

        let px = 0, py = 0, pz = 0, n = 0;
        for (const [a, b] of EDGES) {
          const va = corner[a], vb = corner[b];
          if (va > 0 === vb > 0) continue;
          const t = va / (va - vb);
          px += (a & 1) + t * ((b & 1) - (a & 1));
          py += ((a >> 1) & 1) + t * (((b >> 1) & 1) - ((a >> 1) & 1));
          pz += ((a >> 2) & 1) + t * (((b >> 2) & 1) - ((a >> 2) & 1));
          n++;
        }
        cellIndex[(z * C + y) * C + x] = positions.length / 3;
        const fx = px / n, fy = py / n, fz = pz / n;
        positions.push(sx + x + fx, sy + y + fy, sz + z + fz);

        // Inside is positive, so the outward normal is the negative gradient.
        gradientAt(x, y, z, fx, fy, fz);
        const len = Math.hypot(grad[0], grad[1], grad[2]);
        if (len > 0) normals.push(-grad[0] / len, -grad[1] / len, -grad[2] / len);
        else normals.push(0, 0, 1);
      }
    }
  }

  // Quads for sign changes on edges from owned sample points p (sample
  // index 1..BRICK on every axis) to p + e_axis. The four cells around the
  // edge are p, p - e_b, p - e_c, p - e_b - e_c (cell index = sample index).
  const indices: number[] = [];
  const cell = (x: number, y: number, z: number): number => cellIndex[(z * C + y) * C + x];
  for (let z = 1; z <= BRICK; z++) {
    for (let y = 1; y <= BRICK; y++) {
      for (let x = 1; x <= BRICK; x++) {
        const inside = at(x, y, z) > 0;
        for (let axis = 0; axis < 3; axis++) {
          const nx = x + (axis === 0 ? 1 : 0), ny = y + (axis === 1 ? 1 : 0), nz = z + (axis === 2 ? 1 : 0);
          if (inside === at(nx, ny, nz) > 0) continue;
          // (axis, b, c) is a right-handed cyclic order.
          const b = (axis + 1) % 3, c = (axis + 2) % 3;
          const bx_ = b === 0 ? 1 : 0, by_ = b === 1 ? 1 : 0, bz_ = b === 2 ? 1 : 0;
          const cx_ = c === 0 ? 1 : 0, cy_ = c === 1 ? 1 : 0, cz_ = c === 2 ? 1 : 0;
          const v0 = cell(x - bx_ - cx_, y - by_ - cy_, z - bz_ - cz_);
          const v1 = cell(x - cx_, y - cy_, z - cz_);
          const v2 = cell(x, y, z);
          const v3 = cell(x - bx_, y - by_, z - bz_);
          if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) continue;
          // CCW seen from +axis; flip when the outside is on the -axis side.
          if (inside) indices.push(v0, v1, v2, v0, v2, v3);
          else indices.push(v0, v2, v1, v0, v3, v2);
        }
      }
    }
  }
  if (indices.length === 0) return null;
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}

/** Brick ranges whose meshes read any voxel in [x0, x1] etc. (inclusive). */
export function affectedBricks(
  b: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number },
): { bx0: number; by0: number; bz0: number; bx1: number; by1: number; bz1: number } {
  // A brick reads samples start-2 .. start+BRICK+1.
  return {
    bx0: (b.x0 - 2) >> 4, by0: (b.y0 - 2) >> 4, bz0: (b.z0 - 2) >> 4,
    bx1: (b.x1 + 2) >> 4, by1: (b.y1 + 2) >> 4, bz1: (b.z1 + 2) >> 4,
  };
}
