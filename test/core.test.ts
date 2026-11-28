import assert from "node:assert/strict";
import { test } from "node:test";
import { forEachVoxel } from "../src/core/brush.ts";
import { MAX_RADIUS, SUB } from "../src/core/constants.ts";
import { brickCoords, brickKey, Field, packedBytes, packRecord, type DeltaRecord } from "../src/core/field.ts";
import { inverseOf, OpError, parseOp, type Op } from "../src/core/op.ts";
import { Replica } from "../src/core/replica.ts";
import { randomOp } from "../src/sim/gen.ts";
import { mulberry32 } from "../src/sim/rng.ts";

const EMPTY_HASH = new Field().hash();

function sampleOps(seed: number, n: number): Op[] {
  const rng = mulberry32(seed);
  return Array.from({ length: n }, (_, i) => randomOp(rng, `op${i}`, "u"));
}

test("a single stamp touches voxels symmetrically around an on-grid centre", () => {
  const op = parseOp({ tool: "draw", id: "a", author: "u", sign: 1, strength: 10, radius: 3 * SUB, stamps: [0, 0, 0] });
  const seen = new Map<string, number>();
  forEachVoxel(op, (x, y, z, d) => seen.set(`${x},${y},${z}`, d));
  assert.ok(seen.get("0,0,0")! > 0);
  assert.equal(seen.get("2,0,0"), seen.get("-2,0,0"));
  assert.equal(seen.get("0,2,0"), seen.get("0,0,-2"));
  assert.equal(seen.has("3,0,0"), false, "radius is exclusive");
});

test("an op followed by its inverse leaves the field empty", () => {
  const replica = new Replica();
  for (const op of sampleOps(7, 20)) {
    replica.apply(op);
    replica.apply(inverseOf(op, `${op.id}~undo`));
  }
  assert.equal(replica.hash(), EMPTY_HASH);
  assert.equal(replica.field.canonicalBricks().length, 0);
});

test("undo in any order relative to other ops still cancels exactly", () => {
  const ops = sampleOps(8, 30);
  const withUndo = new Replica();
  const reference = new Replica();
  // Undo every third op, applying the inverse before the original.
  for (const [i, op] of ops.entries()) {
    if (i % 3 === 0) withUndo.apply(inverseOf(op, `${op.id}~undo`));
  }
  for (const [i, op] of ops.entries()) {
    withUndo.apply(op);
    if (i % 3 !== 0) reference.apply(op);
  }
  assert.equal(withUndo.hash(), reference.hash());
});

test("duplicate deliveries are applied once", () => {
  const [op] = sampleOps(9, 1);
  const once = new Replica();
  once.apply(op);
  const twice = new Replica();
  assert.equal(twice.apply(op), true);
  assert.equal(twice.apply(op), false);
  assert.equal(twice.hash(), once.hash());
});

test("int32 wrap-around keeps addition order-independent", () => {
  const a = new Field();
  a.add(0, 0, 0, 2 ** 31 - 1);
  a.add(0, 0, 0, 5);
  a.add(0, 0, 0, -10);
  const b = new Field();
  b.add(0, 0, 0, -10);
  b.add(0, 0, 0, 5);
  b.add(0, 0, 0, 2 ** 31 - 1);
  assert.equal(a.hash(), b.hash());
  assert.equal(a.get(0, 0, 0), 2 ** 31 - 6);
});

test("snapshot round-trips, and snapshot + remaining ops equals the full history", () => {
  const ops = sampleOps(10, 40);
  const full = new Replica();
  for (const op of ops) full.apply(op);

  const head = new Replica();
  for (const op of ops.slice(0, 25)) head.apply(op);
  const bytes = head.field.serialize();
  assert.equal(Field.deserialize(bytes).hash(), head.hash());

  const joined = new Replica(Field.deserialize(bytes));
  for (const op of ops.slice(25)) joined.apply(op);
  assert.equal(joined.hash(), full.hash());
});

test("negative and positive coordinates map to distinct bricks", () => {
  const f = new Field();
  f.add(-1, 0, 0, 1);
  f.add(15, 0, 0, 2);
  f.add(16, 0, 0, 3);
  assert.equal(f.get(-1, 0, 0), 1);
  assert.equal(f.get(15, 0, 0), 2);
  assert.equal(f.get(16, 0, 0), 3);
  assert.equal(f.get(0, 0, 0), 0);
  assert.equal(f.canonicalBricks().length, 3);
});

test("parseOp rejects malformed input", () => {
  const ok = { id: "a", author: "u", tool: "draw", sign: 1, strength: 10, radius: SUB, stamps: [0, 0, 0] };
  assert.doesNotThrow(() => parseOp(ok));
  assert.doesNotThrow(() => parseOp({ ...ok, tool: "smooth" }));
  const bad: unknown[] = [
    null,
    { ...ok, sign: 0 },
    { ...ok, strength: 1.5 },
    { ...ok, strength: 0 },
    { ...ok, radius: MAX_RADIUS + 1 },
    { ...ok, stamps: [] },
    { ...ok, stamps: [0, 0] },
    { ...ok, stamps: [0, 0, 0.5] },
    { ...ok, stamps: [0, 0, 1e12] },
    { ...ok, id: "" },
    { ...ok, tool: undefined },
    { ...ok, tool: "pinch" },
    { ...ok, tool: "smooth", sign: -1 },
  ];
  for (const input of bad) assert.throws(() => parseOp(input), OpError, JSON.stringify(input));
});

test("brickCoords inverts brickKey", () => {
  for (const c of [[0, 0, 0], [-1, 5, -128], [127, -128, 3]] as const) {
    assert.deepEqual(brickCoords(brickKey(c[0], c[1], c[2])), [...c]);
  }
});

test("under a write clamp, subtracting the recorded change restores the field; the inverse op overshoots", () => {
  const clamp = { clampOnWrite: { min: 0, max: 400_000 } };
  const ops = sampleOps(11, 12);
  const base = new Field(clamp);
  for (const op of ops.slice(0, 6)) base.applyOp(op);
  const before = base.hash();

  // A strong carve, like the reported case: much of it hits the floor at 0.
  const carve = { ...ops[6], id: "carve", sign: -1 as const, strength: 1024 };
  const viaRecord = Field.deserialize(base.serialize(), clamp);
  const record: DeltaRecord = new Map();
  viaRecord.applyOp(carve, record);
  viaRecord.applyRecord(record, -1);
  assert.equal(viaRecord.hash(), before);

  const viaInverse = Field.deserialize(base.serialize(), clamp);
  viaInverse.applyOp(carve);
  viaInverse.applyOp(inverseOf(carve, "carve~undo"));
  assert.notEqual(viaInverse.hash(), before, "inverse op should overshoot where the carve hit the clamp");
});

test("without a clamp, the recorded change equals the op's own effect", () => {
  const [op] = sampleOps(12, 1);
  const f = new Field();
  const record: DeltaRecord = new Map();
  f.applyOp(op, record);
  const fromRecord = new Field();
  fromRecord.applyRecord(record, 1);
  assert.equal(fromRecord.hash(), f.hash());
});

test("a packed record takes back the same change as the full record, in less space for small strokes", () => {
  const clamp = { clampOnWrite: { min: 0, max: 400_000 } };
  const ops = sampleOps(13, 8);
  const base = new Field(clamp);
  for (const op of ops.slice(0, 5)) base.applyOp(op);
  const before = base.hash();
  let changed = 0;
  for (const op of ops.slice(5)) {
    const f = Field.deserialize(base.serialize(), clamp);
    const record: DeltaRecord = new Map();
    f.applyOp({ ...op, sign: -1 }, record);
    const packed = packRecord(record);
    // A carve over empty space changes nothing under the floor at 0.
    if (record.size > 0) {
      changed++;
      assert.ok(packedBytes(packed) < record.size * 4096 * 4, "packing saves space");
    }
    f.applyPacked(packed, -1);
    assert.equal(f.hash(), before);
  }
  assert.ok(changed > 0, "at least one carve should change the field");
});

test("packRecord keeps a mostly-changed brick whole", () => {
  const record: DeltaRecord = new Map([[brickKey(0, 0, 0), new Int32Array(4096).fill(3)]]);
  const [b] = packRecord(record);
  assert.equal(b.index, null);
  assert.equal(packedBytes([b]), 4096 * 4);
  const f = new Field();
  f.applyPacked([b], 1);
  assert.equal(f.get(5, 6, 7), 3);
});
