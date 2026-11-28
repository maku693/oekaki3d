import assert from "node:assert/strict";
import { test } from "node:test";
import { opBounds } from "../src/core/brush.ts";
import { SUB } from "../src/core/constants.ts";
import { Field, packRecord, type DeltaRecord } from "../src/core/field.ts";
import { mirrorStamps } from "../src/core/mirror.ts";
import { OpError, parseOp, type Op } from "../src/core/op.ts";
import { actionRegion, parseAction, SequencedReplica, SpeculativeClient, type Action, type Entry } from "../src/core/sequenced.ts";
import { fieldOptionsFor } from "../src/sculpt/display.ts";
import { randomStroke } from "../src/sim/gen.ts";
import { DEFAULT_PERMUTATION, runPermutation } from "../src/sim/permutation.ts";
import { mulberry32 } from "../src/sim/rng.ts";
import { DEFAULT_SEQUENCED, runSequenced } from "../src/sim/sequenced.ts";
import { SUITE_SEEDS } from "../src/sim/suite.ts";

const fieldB = (): Field => new Field(fieldOptionsFor("B"));
const v = (n: number): number => n * SUB;

function op(id: string, author: string, fields: Partial<Op> & { stamps: number[] }): Op {
  return parseOp({ tool: "draw", id, author, sign: 1, strength: 1024, radius: v(4), ...fields });
}

/** A solid ball with a ragged surface, so smoothing has something to do. */
function lumpyField(f: Field = fieldB()): Field {
  f.applyOp(op("ball", "s", { radius: v(12), stamps: [0, 0, 0] }));
  const rng = mulberry32(3);
  for (let i = 0; i < 12; i++) f.applyOp(randomStroke(rng, `l${i}`, "s", { smoothRate: 0, mirrorRate: 0 }, { spread: 8, maxRadiusVoxels: 3, maxStamps: 3 }));
  return f;
}

// ---------------------------------------------------------------- smoothing

test("smoothing reduces local variation and leaves a uniform region alone", () => {
  const f = lumpyField();
  // Sum of |discrete Laplacian| around the brush centre (9, 0, 0).
  const roughness = (g: Field): number => {
    let s = 0;
    for (let z = -4; z <= 4; z++) for (let y = -4; y <= 4; y++) for (let x = 5; x <= 13; x++) {
      const n = g.get(x + 1, y, z) + g.get(x - 1, y, z) + g.get(x, y + 1, z) + g.get(x, y - 1, z) + g.get(x, y, z + 1) + g.get(x, y, z - 1);
      s += Math.abs(n - 6 * g.get(x, y, z));
    }
    return s;
  };
  const before = roughness(f);
  const smooth = op("sm", "s", { tool: "smooth", strength: 1024, radius: v(6), stamps: [v(9), 0, 0] });
  f.applyOp(smooth);
  // One full-strength stamp removes about 8%.
  assert.ok(roughness(f) < before * 0.95, `roughness ${before} -> ${roughness(f)}`);

  const flat = fieldB();
  flat.applyOp(op("ball", "s", { radius: v(30), stamps: [0, 0, 0] })); // saturated well past the brush
  const h = flat.hash();
  flat.applyOp({ ...smooth, stamps: [0, 0, 0] });
  assert.equal(flat.hash(), h);
});

test("smoothing depends on voxels one past its brush, and no further", () => {
  // Off-grid centre, so the last voxel of the bounds lies inside the sphere.
  const smooth = op("sm", "s", { tool: "smooth", radius: v(4), stamps: [v(1) / 2, 0, 0] });
  const b = opBounds(smooth)!;
  const region = actionRegion(smooth)!;
  assert.equal(region.x1, b.x1 + 1);
  // No write clamp here, so adding and then removing a probe is exact.
  const result = (x: number): string => {
    const f = lumpyField(new Field());
    if (x !== 0) f.add(x, 0, 0, 100_000);
    f.applyOp(smooth);
    if (x !== 0) f.add(x, 0, 0, -100_000);
    return f.hash();
  };
  const base = result(0);
  assert.notEqual(result(region.x1), base, "a voxel inside the read margin must matter");
  assert.equal(result(region.x1 + 1), base, "a voxel outside the read region must not matter");
});

test("smoothing in mode A diverges with delivery order (why it needs mode B)", () => {
  let diverged = 0;
  for (const seed of SUITE_SEEDS) {
    const r = runPermutation(seed, { ...DEFAULT_PERMUTATION, mix: { smoothRate: 0.3, mirrorRate: 0 } });
    if (!r.converged) diverged++;
  }
  assert.equal(diverged, SUITE_SEEDS.length);
});

// ---------------------------------------------------------------- mirror

test("a mirrored draw stroke on an empty field is symmetric across x = 0", () => {
  const f = fieldB();
  f.applyOp(op("m", "s", { radius: v(5), stamps: mirrorStamps([v(3) + 77, v(2), -v(1), v(7), v(4) + 5, 0, 0, 0, v(2)]) }));
  let checked = 0;
  for (let z = -8; z <= 8; z++) for (let y = -8; y <= 12; y++) for (let x = 1; x <= 14; x++) {
    assert.equal(f.get(x, y, z), f.get(-x, y, z), `${x},${y},${z}`);
    if (f.get(x, y, z) !== 0) checked++;
  }
  assert.ok(checked > 100);
  assert.deepEqual(mirrorStamps([0, 1, 2]), [0, 1, 2], "a stamp on the plane is not doubled");
});

// ---------------------------------------------------------------- rollback and the client

test("subtracting records newest first restores the clamped field exactly", () => {
  const f = lumpyField();
  const h = f.hash();
  const rng = mulberry32(11);
  const recs: DeltaRecord[] = [];
  for (let i = 0; i < 20; i++) {
    const r: DeltaRecord = new Map();
    f.applyOp(randomStroke(rng, `r${i}`, "u"), r);
    recs.push(r);
  }
  assert.notEqual(f.hash(), h);
  for (let i = recs.length - 1; i >= 0; i--) f.applyPacked(packRecord(recs[i]), -1);
  assert.equal(f.hash(), h);
});

/** One client against a hand-driven server; `sent` is what reached the server. */
function harness(opts: { smoothMargin?: number } = {}) {
  const server = new SequencedReplica(fieldB());
  const sent: Action[] = [];
  const client = new SpeculativeClient({ author: "me", field: fieldB(), send: (a) => sent.push(a), ...opts });
  const sequence = (a: Action): Entry => {
    const e = { seq: server.seq + 1, action: parseAction(a) };
    server.apply(e);
    return e;
  };
  return { server, client, sent, sequence };
}

test("a foreign action one voxel inside a pending smooth's read margin forces a rollback", () => {
  // Pending smooth at the origin; the foreign stroke ends just inside the
  // smooth's read margin but outside its brush.
  const run = (smoothMargin: number) => {
    const { server, client, sent, sequence } = harness({ smoothMargin });
    const ball = op("ball", "srv", { radius: v(10), stamps: [0, 0, 0] });
    client.deliver(sequence(ball));
    client.sync();
    // Off-grid centre, so the last voxel of its bounds is inside the brush.
    const smooth = op("me:0", "me", { tool: "smooth", radius: v(6), stamps: [v(6) + v(1) / 2, 0, 0] });
    client.submit(smooth);
    const sb = opBounds(smooth)!;
    // A draw stroke whose bounds start at sb.x1 + 1 and which really
    // writes there (the voxel at its very edge would get zero weight).
    const fr = v(2);
    const foreign = op("them:0", "them", { radius: fr, stamps: [v(sb.x1) + fr + 1, 0, 0] });
    assert.equal(opBounds(foreign)!.x0, sb.x1 + 1);
    client.deliver(sequence(foreign));
    client.deliver(sequence(sent[0]));
    client.sync();
    return { same: client.field.hash() === server.field.hash(), stats: client.stats };
  };
  const ok = run(1);
  assert.ok(ok.same);
  assert.equal(ok.stats.rollbacks, 1);
  const bad = run(0);
  assert.equal(bad.stats.rollbacks, 0, "without the margin the client thinks they commute");
  assert.ok(!bad.same, "and then it diverges from the server");
});

test("own strokes confirmed in order need no rollback; disjoint foreign strokes commute", () => {
  const { server, client, sent, sequence } = harness();
  client.submit(op("me:0", "me", { stamps: [0, 0, 0] }));
  client.submit(op("me:1", "me", { stamps: [v(2), 0, 0] }));
  client.deliver(sequence(op("far", "them", { stamps: [v(40), 0, 0] })));
  for (const a of sent) client.deliver(sequence(a));
  client.sync();
  assert.deepEqual({ ...client.stats, rollbackMs: 0, maxRollbackMs: 0 }, { echoes: 2, commuted: 1, rollbacks: 0, replayed: 0, rollbackMs: 0, maxRollbackMs: 0 });
  assert.equal(client.field.hash(), server.field.hash());
  assert.equal(client.pendingCount, 0);
});

test("undo right after a stroke restores the field exactly, on the client and the server", () => {
  const { server, client, sent, sequence } = harness();
  client.deliver(sequence(op("ball", "srv", { radius: v(10), stamps: [0, 0, 0] })));
  client.sync();
  const h = server.field.hash();
  client.submit(op("me:0", "me", { sign: -1, radius: v(5), stamps: [v(8), 0, 0] }));
  client.submit(op("me:1", "me", { tool: "smooth", radius: v(5), stamps: [v(8), v(3), 0] }));
  const id = client.undo(["me:0", "me:1"]);
  assert.ok(id !== null);
  assert.equal(client.field.hash(), h, "applied at once on the client");
  assert.equal(sent.length, 2, "the undo waits for its targets to be sequenced");
  client.deliver(sequence(sent[0]));
  client.deliver(sequence(sent[1]));
  client.sync();
  assert.equal(sent.length, 3);
  assert.equal(sent[2].tool, "undo");
  client.deliver(sequence(sent[2]));
  client.sync();
  assert.equal(server.field.hash(), h);
  assert.equal(client.field.hash(), h);
  assert.equal(client.canUndo("me:0"), false);
});

test("strokes made after an unsent undo wait behind it, so the server sees the client's order", () => {
  const { client, sent } = harness();
  client.submit(op("me:0", "me", { stamps: [0, 0, 0] }));
  client.undo(["me:0"]);
  client.submit(op("me:1", "me", { stamps: [v(1), 0, 0] }));
  assert.deepEqual(sent.map((a) => a.id), ["me:0"]);
});

test("parseAction validates undo payloads", () => {
  const good = { id: "u", author: "a", tool: "undo", targets: ["x"], delta: [{ key: 5, index: new Uint16Array([1, 3]), delta: new Int32Array([4, -2]) }] };
  const parsed = parseAction(good);
  assert.equal(parsed.tool, "undo");
  const bad: unknown[] = [
    { ...good, delta: [{ key: 5, index: new Uint16Array([3, 1]), delta: new Int32Array([4, -2]) }] },
    { ...good, delta: [{ key: 5, index: new Uint16Array([1]), delta: new Int32Array([4, -2]) }] },
    { ...good, delta: [{ key: -1, index: new Uint16Array([1]), delta: new Int32Array([4]) }] },
    { ...good, delta: [{ key: 5, index: null, delta: new Int32Array(10) }] },
    { ...good, delta: [good.delta[0], good.delta[0]] },
    { ...good, delta: [{ key: 5, index: [1], delta: [4] }] },
    { ...good, targets: [3] },
    { id: "s", author: "a", tool: "smooth", sign: -1, strength: 1, radius: 256, stamps: [0, 0, 0] },
  ];
  for (const b of bad) assert.throws(() => parseAction(b), OpError, JSON.stringify(b));
});

// ---------------------------------------------------------------- network

for (const seed of SUITE_SEEDS) {
  for (const fifo of [true, false]) {
    test(`mode B relay with rollback, smoothing, mirror, undo and a late joiner converges (seed ${seed}${fifo ? "" : ", reordered uplinks"})`, () => {
      const r = runSequenced(seed, { ...DEFAULT_SEQUENCED, fifo });
      assert.ok(r.converged, JSON.stringify(r.hashes));
      assert.equal(r.hashes.length, 6); // 4 clients + late joiner + relay
      assert.equal(r.pendingLeft, 0);
      assert.ok(r.undos > 0 && r.smooths > 0, "scenario should exercise undo and smoothing");
      assert.ok(r.lateJoinSnapshotSeq > 1, "late joiner should start from a non-empty snapshot");
      // Every client path is exercised: in-order echo, commute, rollback.
      assert.ok(r.stats.echoes > 0 && r.stats.commuted > 0 && r.stats.rollbacks > 0, JSON.stringify(r.stats));
    });
  }
}

test("negative control: without rollback the same mode B scenario diverges", () => {
  // Same actions, same undos; only the rollback is missing. If this ever
  // converges, the scenario no longer exercises conflicting order.
  let diverged = 0;
  for (const seed of SUITE_SEEDS) {
    const r = runSequenced(seed, { ...DEFAULT_SEQUENCED, client: { rollback: false } });
    assert.equal(r.relayedOps, runSequenced(seed).relayedOps);
    if (!r.converged) diverged++;
  }
  assert.equal(diverged, SUITE_SEEDS.length);
});
