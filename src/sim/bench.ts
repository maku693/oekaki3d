// Cost of one mode B rollback, in the situation the app produces: the user
// is mid-stroke with `pending` unconfirmed ops (the app sends one op per
// frame, so pending ~ round-trip time x 60), and someone else's stroke that
// overlaps them is sequenced first. Runs in Node and in the browser.

import { SUB } from "../core/constants.ts";
import { Field } from "../core/field.ts";
import { parseOp, type Op, type Tool } from "../core/op.ts";
import { SpeculativeClient } from "../core/sequenced.ts";
import { fieldOptionsFor } from "../sculpt/display.ts";

export interface BenchCase {
  tool: Tool;
  /** Brush radius in voxels. */
  radius: number;
  /** Unconfirmed own ops when the foreign stroke arrives. */
  pending: number;
  /** Stamps per op (one op per frame; more stamps = faster finger). */
  stampsPerOp: number;
}

export interface BenchResult extends BenchCase {
  /** Median time of the sync that rolls back, applies the foreign stroke and replays. */
  rollbackMs: number;
  /** Time to apply one pending op the first time (one frame's work without conflicts):
   *  all pending ops timed together and divided, since Safari's clock ticks in 1 ms. */
  opMs: number;
  /** Memory held for rolling back the pending ops. */
  pendingBytes: number;
}

/** The app's starting shape: a ball whose surface sits at about 28 voxels. */
const SEED = parseOp({ tool: "draw", id: "seed", author: "server", sign: 1, strength: 1024, radius: 40 * SUB, stamps: [0, 0, 0] });
const SURFACE = 28;

let seedBytes: Uint8Array | null = null;
function seedField(): Field {
  if (seedBytes === null) {
    const f = new Field(fieldOptionsFor("B"));
    f.applyOp(SEED);
    seedBytes = f.serialize();
  }
  return Field.deserialize(seedBytes, fieldOptionsFor("B"));
}

/** Stamps along the equator of the ball, spaced like the app (0.15 x radius). */
function pathStamps(c: BenchCase, from: number, n: number): number[] {
  const step = Math.max(0.5, c.radius * 0.15) / SURFACE;
  const out: number[] = [];
  for (let i = from; i < from + n; i++) {
    const a = i * step;
    out.push(Math.round(Math.cos(a) * SURFACE * SUB), 0, Math.round(Math.sin(a) * SURFACE * SUB));
  }
  return out;
}

const median = (xs: number[]): number => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];

export function benchRollback(c: BenchCase, reps = 5): BenchResult {
  const rollback: number[] = [];
  const perOp: number[] = [];
  let pendingBytes = 0;
  for (let rep = 0; rep < reps; rep++) {
    const client = new SpeculativeClient({ author: "me", field: seedField(), seq: 1, send: () => {} });
    const ops: Op[] = [];
    for (let i = 0; i < c.pending; i++) {
      ops.push(parseOp({
        tool: c.tool, id: `me:${i}`, author: "me", sign: 1, strength: 384,
        radius: c.radius * SUB, stamps: pathStamps(c, i * c.stampsPerOp, c.stampsPerOp),
      }));
    }
    const t1 = performance.now();
    for (const op of ops) client.submit(op);
    perOp.push((performance.now() - t1) / c.pending);
    pendingBytes = client.pendingBytes;
    // Someone else's stroke over the start of our path, sequenced first.
    const foreign = parseOp({ tool: "draw", id: "them:0", author: "them", sign: 1, strength: 384, radius: c.radius * SUB, stamps: pathStamps(c, 0, c.stampsPerOp) });
    const t0 = performance.now();
    client.deliver({ seq: 2, action: foreign });
    client.sync();
    rollback.push(performance.now() - t0);
    if (client.stats.rollbacks !== 1) throw new Error("bench did not roll back");
  }
  return { ...c, rollbackMs: median(rollback), opMs: median(perOp), pendingBytes };
}

/** Default brush (8), large (16) and the app's maximum (32); 100 ms and 300 ms round trips. */
export const BENCH_CASES: BenchCase[] = [];
for (const tool of ["draw", "smooth"] as const)
  for (const radius of [8, 16, 32])
    for (const pending of [6, 18]) BENCH_CASES.push({ tool, radius, pending, stampsPerOp: 3 });

export function formatBench(rows: readonly BenchResult[]): string {
  // Labels are padded for a monospace font where kana take two columns.
  const lines = ["道具     半径 未確定 巻き戻し  1操作  メモリ"];
  for (const r of rows) {
    lines.push(
      `${r.tool === "draw" ? "盛る    " : "なめらか"} ${String(r.radius).padStart(4)} ${String(r.pending).padStart(6)} ` +
      `${r.rollbackMs.toFixed(1).padStart(6)}ms ${r.opMs.toFixed(1).padStart(5)}ms ${(r.pendingBytes / 1048576).toFixed(1).padStart(4)}MB`,
    );
  }
  return lines.join("\n");
}
