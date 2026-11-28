import assert from "node:assert/strict";
import { test } from "node:test";
import { opBounds } from "../src/core/brush.ts";
import { SUB } from "../src/core/constants.ts";
import { Field } from "../src/core/field.ts";
import { parseOp } from "../src/core/op.ts";
import { fieldOptionsFor, fieldSampler, ISO } from "../src/sculpt/display.ts";
import { affectedBricks, meshBrick, type BrickMesh } from "../src/sculpt/mesher.ts";
import { pick } from "../src/sculpt/pick.ts";

// One full-strength stamp: peak 2^20, falloff (1 - t)^2 crosses ISO = 2^18
// at t = 0.5, i.e. at radius * sqrt(0.5).
const R = 40;
const EXPECTED_RADIUS = R * Math.SQRT1_2;
const sphere = parseOp({ tool: "draw", id: "s", author: "t", sign: 1, strength: 1024, radius: R * SUB, stamps: [0, 0, 0] });

function sphereField(): Field {
  const f = new Field();
  f.applyOp(sphere);
  return f;
}

function meshAll(f: Field): BrickMesh[] {
  const b = affectedBricks(opBounds(sphere)!);
  const sample = fieldSampler(f);
  const out: BrickMesh[] = [];
  for (let z = b.bz0; z <= b.bz1; z++)
    for (let y = b.by0; y <= b.by1; y++)
      for (let x = b.bx0; x <= b.bx1; x++) {
        const m = meshBrick(sample, x, y, z);
        if (m) out.push(m);
      }
  return out;
}

test("sphere mesh sits at the expected radius with outward normals and winding", () => {
  const meshes = meshAll(sphereField());
  assert.ok(meshes.length > 8, "sphere spans several bricks");
  let tris = 0, badWinding = 0;
  for (const m of meshes) {
    const p = m.positions, n = m.normals;
    for (let i = 0; i < p.length; i += 3) {
      const r = Math.hypot(p[i], p[i + 1], p[i + 2]);
      assert.ok(Math.abs(r - EXPECTED_RADIUS) < 1.5, `vertex radius ${r}`);
      assert.ok(n[i] * p[i] + n[i + 1] * p[i + 1] + n[i + 2] * p[i + 2] > 0, "normal points outward");
    }
    for (let t = 0; t < m.indices.length; t += 3) {
      const [a, b, c] = [m.indices[t] * 3, m.indices[t + 1] * 3, m.indices[t + 2] * 3];
      const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      const nx = e1[1] * e2[2] - e1[2] * e2[1], ny = e1[2] * e2[0] - e1[0] * e2[2], nz = e1[0] * e2[1] - e1[1] * e2[0];
      if (nx * p[a] + ny * p[a + 1] + nz * p[a + 2] <= 0) badWinding++;
      tris++;
    }
  }
  assert.equal(badWinding, 0, `${badWinding} of ${tris} triangles face inward`);
});

test("meshes from separate bricks join into a closed surface", () => {
  // Every edge of a closed surface is shared by exactly two triangles.
  // Bricks duplicate shared vertices, so key vertices by position.
  const key = (p: Float32Array, i: number): string => `${p[i].toFixed(4)},${p[i + 1].toFixed(4)},${p[i + 2].toFixed(4)}`;
  const edges = new Map<string, number>();
  for (const m of meshAll(sphereField())) {
    for (let t = 0; t < m.indices.length; t += 3) {
      const ks = [0, 1, 2].map((j) => key(m.positions, m.indices[t + j] * 3));
      for (let j = 0; j < 3; j++) {
        const e = [ks[j], ks[(j + 1) % 3]].sort().join("|");
        edges.set(e, (edges.get(e) ?? 0) + 1);
      }
    }
  }
  const open = [...edges.values()].filter((c) => c !== 2).length;
  assert.equal(open, 0, `${open} of ${edges.size} edges are not shared by exactly two triangles`);
});

test("picking hits the sphere surface along an axis and misses beside it", () => {
  const sample = fieldSampler(sphereField());
  const hit = pick(sample, { ox: 0.3, oy: 0.2, oz: 200, dx: 0, dy: 0, dz: -1 }, -64, 63);
  assert.ok(hit);
  assert.ok(Math.abs(hit.z - EXPECTED_RADIUS) < 1, `hit z ${hit.z}`);
  assert.equal(pick(sample, { ox: 50, oy: 50, oz: 200, dx: 0, dy: 0, dz: -1 }, -64, 63), null);
});

test("mode B caps values, so one carve pass removes thick material; mode A does not", () => {
  const center = (f: Field): number => f.get(0, 0, 0);
  const carve = parseOp({ tool: "draw", id: "c", author: "t", sign: -1, strength: 1024, radius: R * SUB, stamps: [0, 0, 0] });
  for (const mode of ["A", "B"] as const) {
    const f = new Field(fieldOptionsFor(mode));
    for (let i = 0; i < 5; i++) f.applyOp({ ...sphere, id: `s${i}` });
    f.applyOp(carve);
    const solid = center(f) > ISO;
    assert.equal(solid, mode === "A", `mode ${mode}: centre value ${center(f)}`);
  }
});

test("remeshing only the affected bricks matches a full remesh", () => {
  const f = sphereField();
  const sample = () => fieldSampler(f);
  const all = affectedBricks({ x0: -48, y0: -48, z0: -48, x1: 47, y1: 47, z1: 47 });
  const meshes = new Map<string, BrickMesh | null>();
  const meshRange = (b: ReturnType<typeof affectedBricks>, into: Map<string, BrickMesh | null>): void => {
    const s = sample();
    for (let z = b.bz0; z <= b.bz1; z++)
      for (let y = b.by0; y <= b.by1; y++)
        for (let x = b.bx0; x <= b.bx1; x++) into.set(`${x},${y},${z}`, meshBrick(s, x, y, z));
  };
  meshRange(all, meshes);

  // Small strokes on the sphere surface whose bounds end exactly where a
  // neighbouring brick's sample window ends (x0 = 17, x1 = -18 with r = 3),
  // plus a couple across brick borders, both signs.
  const strokes = [[20, 0, 20, 1], [-21, 0, 19, -1], [15.5, 0, 24, 1], [-16, 16, 17.5, -1]];
  for (const [i, [x, y, z, sign]] of strokes.entries()) {
    const op = parseOp({ tool: "draw", id: `e${i}`, author: "t", sign, strength: 1024, radius: 3 * SUB, stamps: [x * SUB, y * SUB, z * SUB] });
    f.applyOp(op);
    meshRange(affectedBricks(opBounds(op)!), meshes);
  }
  const full = new Map<string, BrickMesh | null>();
  meshRange(all, full);
  for (const [k, m] of full) {
    assert.deepEqual(meshes.get(k)?.positions, m?.positions, `brick ${k} positions are stale`);
    assert.deepEqual(meshes.get(k)?.normals, m?.normals, `brick ${k} normals are stale`);
  }
});

test("affectedBricks covers every brick whose mesh reads a changed voxel", () => {
  // Change one voxel on the surface at each offset around brick borders and
  // compare every nearby brick's mesh before and after.
  const meshAt = (f: Field, x: number, y: number, z: number) => meshBrick(fieldSampler(f), x, y, z);
  for (const vx of [-18, -17, -16, -15, -14, 14, 15, 16, 17, 18]) {
    const vz = Math.round(Math.sqrt(EXPECTED_RADIUS ** 2 - vx * vx));
    const before = sphereField();
    const after = sphereField();
    after.add(vx, 0, vz, ISO / 2);
    const range = affectedBricks({ x0: vx, y0: 0, z0: vz, x1: vx, y1: 0, z1: vz });
    for (let bz = (vz >> 4) - 1; bz <= (vz >> 4) + 1; bz++)
      for (let by = -2; by <= 1; by++)
        for (let bx = (vx >> 4) - 1; bx <= (vx >> 4) + 1; bx++) {
          const a = meshAt(before, bx, by, bz), b = meshAt(after, bx, by, bz);
          const changed = JSON.stringify([a?.positions, a?.normals]) !== JSON.stringify([b?.positions, b?.normals]);
          const inRange = bx >= range.bx0 && bx <= range.bx1 && by >= range.by0 && by <= range.by1 && bz >= range.bz0 && bz <= range.bz1;
          assert.ok(!changed || inRange, `voxel (${vx}, 0, ${vz}) changed brick (${bx}, ${by}, ${bz}) outside affectedBricks`);
        }
  }
});

test("the 256^3 seed ball is round and twice the size of the 128^3 one", async () => {
  const { seedStroke } = await import("../src/sculpt/seed.ts");
  const surface = (half: 64 | 128) => {
    const f = new Field(fieldOptionsFor("B"));
    f.applyOp(parseOp({ tool: "draw", id: "seed", author: "t", sign: 1, strength: 1024, ...seedStroke(half) }));
    // Distance to the surface along several directions, to a quarter voxel.
    return [[1, 0, 0], [0, -1, 0], [1, 1, 0], [-1, 1, 1], [2, 1, -3]].map(([x, y, z]) => {
      const l = Math.hypot(x, y, z);
      let t = 0;
      while (f.get(Math.round((x / l) * t), Math.round((y / l) * t), Math.round((z / l) * t)) > ISO) t += 0.25;
      return t;
    });
  };
  const small = surface(64), big = surface(128);
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  assert.ok(Math.max(...big) - Math.min(...big) <= 1.5, `256^3 radii ${big}`);
  assert.ok(Math.abs(mean(big) - 2 * mean(small)) <= 1.5, `${mean(big)} vs 2 x ${mean(small)}`);
});
