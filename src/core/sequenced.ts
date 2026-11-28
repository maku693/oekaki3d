// Sync mode B: the server's sequence order is the truth. Every replica
// applies the same actions in the same order to a field clamped on write,
// so order-dependent tools (smoothing, clamping) still converge.

import { opBounds, type VoxelBounds } from "./brush.ts";
import { BRICK_HALF, BRICK_VOLUME, WORLD_HALF } from "./constants.ts";
import { brickBounds, mergeRecords, packedBytes, packRecord, type DeltaRecord, type Field, type PackedBrick, type PackedRecord } from "./field.ts";
import { OpError, parseOp, type Op } from "./op.ts";

/**
 * Takes back strokes by value: `delta` is the summed change the target
 * strokes actually made when they were sequenced, and every replica
 * subtracts it (clamped). Replicas need no history of other people's
 * strokes, and a snapshot is just the field.
 */
export interface UndoOp {
  readonly id: string;
  readonly author: string;
  readonly tool: "undo";
  /** Ids of the strokes taken back. Informational: applying needs only `delta`. */
  readonly targets: readonly string[];
  readonly delta: PackedRecord;
}

export type Action = Op | UndoOp;

/** A sequenced action: the server's order, starting at 1. */
export interface Entry {
  readonly seq: number;
  readonly action: Action;
}

/** Largest undo payload accepted (bytes of packed delta). */
export const MAX_UNDO_BYTES = 8 * 1024 * 1024;
const MAX_KEY = (2 * BRICK_HALF) ** 3 - 1;

/** Validates an untrusted action and returns a clean copy. */
export function parseAction(input: unknown): Action {
  if (typeof input !== "object" || input === null) throw new OpError("action must be an object");
  const o = input as Record<string, unknown>;
  if (o.tool !== "undo") return parseOp(input);
  if (typeof o.id !== "string" || o.id.length === 0 || o.id.length > 128) throw new OpError("id must be a string of 1-128 chars");
  if (typeof o.author !== "string" || o.author.length === 0 || o.author.length > 64) throw new OpError("author must be a string of 1-64 chars");
  const t = o.targets;
  if (!Array.isArray(t) || t.length > 1024 || !t.every((x) => typeof x === "string" && x.length > 0 && x.length <= 128)) {
    throw new OpError("targets must be up to 1024 ids");
  }
  if (!Array.isArray(o.delta)) throw new OpError("delta must be an array of bricks");
  const keys = new Set<number>();
  const delta: PackedBrick[] = [];
  for (const b of o.delta as unknown[]) {
    const { key, index, delta: d } = (b ?? {}) as Record<string, unknown>;
    if (typeof key !== "number" || !Number.isInteger(key) || key < 0 || key > MAX_KEY || keys.has(key)) {
      throw new OpError("delta brick keys must be distinct in-world keys");
    }
    keys.add(key);
    if (!(d instanceof Int32Array)) throw new OpError("brick delta must be an Int32Array");
    if (index === null) {
      if (d.length !== BRICK_VOLUME) throw new OpError("whole-brick delta must cover the brick");
      delta.push({ key, index: null, delta: d.slice() });
      continue;
    }
    if (!(index instanceof Uint16Array) || index.length !== d.length || index.length === 0) {
      throw new OpError("brick index must be a Uint16Array matching delta");
    }
    for (let i = 0; i < index.length; i++) {
      if (index[i] >= BRICK_VOLUME || (i > 0 && index[i] <= index[i - 1])) throw new OpError("brick index must be increasing and in range");
    }
    delta.push({ key, index: index.slice(), delta: d.slice() });
  }
  if (packedBytes(delta) > MAX_UNDO_BYTES) throw new OpError("undo delta too large");
  return { id: o.id, author: o.author, tool: "undo", targets: t.slice() as string[], delta };
}

/** Applies one action; with `record`, also accumulates the change actually made. */
export function applyAction(field: Field, action: Action, record?: DeltaRecord): void {
  if (action.tool === "undo") field.applyPacked(action.delta, -1, record);
  else field.applyOp(action, record);
}

function grow(b: VoxelBounds | null, n: number): VoxelBounds | null {
  if (b === null || n === 0) return b;
  const lo = -WORLD_HALF, hi = WORLD_HALF - 1;
  return {
    x0: Math.max(lo, b.x0 - n), y0: Math.max(lo, b.y0 - n), z0: Math.max(lo, b.z0 - n),
    x1: Math.min(hi, b.x1 + n), y1: Math.min(hi, b.y1 + n), z1: Math.min(hi, b.z1 + n),
  };
}

/**
 * Every voxel the action reads or writes. Two actions whose regions are
 * disjoint give the same result, and the same records, in either order.
 * Smoothing reads one voxel past its brush; `smoothMargin` exists only so
 * a test can show that leaving that out breaks convergence.
 */
export function actionRegion(action: Action, smoothMargin = 1): VoxelBounds | null {
  if (action.tool === "undo") return brickBounds(action.delta.map((b) => b.key));
  const b = opBounds(action);
  return action.tool === "smooth" ? grow(b, smoothMargin) : b;
}

export function overlaps(a: VoxelBounds, b: VoxelBounds): boolean {
  return a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1 && a.z0 <= b.z1 && b.z0 <= a.z1;
}

/** The server's copy (and the reference in tests): applies entries strictly in order. */
export class SequencedReplica {
  readonly field: Field;
  seq: number;

  constructor(field: Field, seq = 0) {
    this.field = field;
    this.seq = seq;
  }

  apply(entry: Entry): void {
    if (entry.seq !== this.seq + 1) throw new Error(`expected seq ${this.seq + 1}, got ${entry.seq}`);
    applyAction(this.field, entry.action);
    this.seq = entry.seq;
  }
}

/** One of this client's actions that the server has not sequenced yet. */
interface Pending {
  readonly id: string;
  readonly op: Op | null;
  /** For an undo: the strokes it takes back. */
  readonly targets: readonly string[];
  /** For an undo: the payload, fixed once all targets are sequenced and it is sent. */
  delta: PackedRecord | null;
  sent: boolean;
  /** What applying it to the speculative field actually changed; subtracted to roll back. */
  record: PackedRecord;
  region: VoxelBounds | null;
}

export interface ClientStats {
  /** Own actions confirmed with nothing to redo. */
  echoes: number;
  /** Other people's actions applied directly because they touch no pending region. */
  commuted: number;
  /** Times the pending actions were taken back and replayed. */
  rollbacks: number;
  /** Pending actions re-applied by those rollbacks. */
  replayed: number;
  rollbackMs: number;
  maxRollbackMs: number;
}

export interface ClientOptions {
  readonly author: string;
  /** The field as of `seq`, clamped on write. The client edits it in place. */
  readonly field: Field;
  readonly seq?: number;
  readonly send: (action: Action) => void;
  /** Called with each region whose voxels may have changed (for remeshing). */
  readonly onTouch?: (region: VoxelBounds) => void;
  /** Negative control only: false applies others' actions on top without rolling back. */
  readonly rollback?: boolean;
  /** Negative control only: see actionRegion. */
  readonly smoothMargin?: number;
}

/**
 * A client in sync mode B. `field` always shows the confirmed state (every
 * sequenced action up to `seq`) plus this client's pending actions applied
 * on top, in the order they were made.
 *
 * When the server sequences someone else's action that overlaps a pending
 * one, the client subtracts the pending actions' records newest first
 * (which restores the confirmed state exactly, because each record is the
 * change actually made), applies the sequenced actions, and re-applies the
 * pending ones. The field is never copied.
 */
export class SpeculativeClient {
  readonly author: string;
  readonly field: Field;
  seq: number;
  readonly stats: ClientStats = { echoes: 0, commuted: 0, rollbacks: 0, replayed: 0, rollbackMs: 0, maxRollbackMs: 0 };

  private readonly pending: Pending[] = [];
  private readonly buffered = new Map<number, Entry>();
  /** Change each own stroke made as sequenced. Undo payloads are built from these. */
  private readonly confirmed = new Map<string, PackedRecord>();
  private readonly undone = new Set<string>();
  private readonly opts: ClientOptions;
  private counter = 0;

  constructor(opts: ClientOptions) {
    this.opts = opts;
    this.author = opts.author;
    this.field = opts.field;
    this.seq = opts.seq ?? 0;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** Bytes held for rolling back pending actions. */
  get pendingBytes(): number {
    let n = 0;
    for (const p of this.pending) n += packedBytes(p.record);
    return n;
  }

  /** Applies a new stroke of this client's speculatively and sends it. */
  submit(op: Op): void {
    if (op.author !== this.author) throw new Error("not this client's op");
    const p: Pending = { id: op.id, op, targets: [], delta: null, sent: false, record: [], region: null };
    this.pending.push(p);
    this.applyPending(p);
    this.flush();
  }

  /** Whether `id` is an own stroke that can still be taken back. */
  canUndo(id: string): boolean {
    if (this.undone.has(id)) return false;
    return this.confirmed.has(id) || this.pending.some((p) => p.id === id && p.op !== null);
  }

  /**
   * Takes back own strokes. The undo applies at once; it is sent when every
   * target has been sequenced (so its payload is the sequenced change), and
   * later actions wait behind it to keep this client's order.
   */
  undo(targets: readonly string[]): string | null {
    if (targets.length === 0 || !targets.every((t) => this.canUndo(t))) return null;
    for (const t of targets) this.undone.add(t);
    const id = `${this.author}~undo${this.counter++}`;
    const p: Pending = { id, op: null, targets: targets.slice(), delta: null, sent: false, record: [], region: null };
    this.pending.push(p);
    this.applyPending(p);
    this.flush();
    return id;
  }

  /** Drops the sequenced record of a stroke that will not be undone (history trimmed). */
  forget(id: string): void {
    this.confirmed.delete(id);
  }

  /** Queues a sequenced entry; duplicates and old entries are ignored. Call sync() to apply. */
  deliver(entry: Entry): void {
    if (entry.seq > this.seq) this.buffered.set(entry.seq, entry);
  }

  /** Applies every queued entry that is next in sequence, rolling back at most once. */
  sync(): void {
    let rolledBack = false;
    let t0 = 0;
    for (let e = this.buffered.get(this.seq + 1); e !== undefined; e = this.buffered.get(this.seq + 1)) {
      this.buffered.delete(e.seq);
      this.seq = e.seq;
      const a = e.action;
      const idx = this.pending.findIndex((p) => p.id === a.id);
      if (!rolledBack) {
        if (idx === 0) {
          // Our oldest pending action, with nothing sequenced in between:
          // it was applied to exactly the confirmed state, so its record stands.
          const p = this.pending.shift()!;
          if (p.op !== null) this.confirmed.set(p.id, p.record);
          this.stats.echoes++;
          continue;
        }
        if (idx < 0 && !this.conflicts(a)) {
          this.applyTouching(a);
          this.stats.commuted++;
          continue;
        }
        if (this.opts.rollback === false) {
          // Keep everything else the same (records, sending) so the only
          // difference from the real client is the missing rollback.
          if (idx >= 0) {
            const p = this.pending.splice(idx, 1)[0];
            if (p.op !== null) this.confirmed.set(p.id, p.record);
          } else {
            this.applyTouching(a);
          }
          continue;
        }
        t0 = performance.now();
        for (let i = this.pending.length - 1; i >= 0; i--) this.revertPending(this.pending[i]);
        rolledBack = true;
        this.stats.rollbacks++;
      }
      // The field now holds exactly the confirmed state.
      if (idx >= 0) {
        const p = this.pending.splice(idx, 1)[0];
        const rec: DeltaRecord = new Map();
        applyAction(this.field, a, rec);
        if (p.op !== null) this.confirmed.set(p.id, packRecord(rec));
      } else {
        this.applyTouching(a);
      }
    }
    if (rolledBack) {
      for (const p of this.pending) this.applyPending(p);
      this.stats.replayed += this.pending.length;
      const ms = performance.now() - t0;
      this.stats.rollbackMs += ms;
      this.stats.maxRollbackMs = Math.max(this.stats.maxRollbackMs, ms);
    }
    this.flush();
  }

  private conflicts(a: Action): boolean {
    const r = actionRegion(a, this.opts.smoothMargin);
    if (r === null) return false;
    for (const p of this.pending) if (p.region !== null && overlaps(r, p.region)) return true;
    return false;
  }

  private applyTouching(a: Action): void {
    const r = actionRegion(a);
    applyAction(this.field, a);
    if (r !== null) this.opts.onTouch?.(r);
  }

  private applyPending(p: Pending): void {
    const rec: DeltaRecord = new Map();
    if (p.op !== null) {
      this.field.applyOp(p.op, rec);
      p.region = actionRegion(p.op, this.opts.smoothMargin);
    } else {
      const delta = p.delta ?? this.targetDelta(p.targets);
      this.field.applyPacked(delta, -1, rec);
      p.region = brickBounds(delta.map((b) => b.key));
    }
    p.record = packRecord(rec);
    if (p.region !== null) this.opts.onTouch?.(p.region);
  }

  private revertPending(p: Pending): void {
    this.field.applyPacked(p.record, -1);
    if (p.region !== null) this.opts.onTouch?.(p.region);
  }

  /** Summed change of the targets: as sequenced, or as currently applied if still pending. */
  private targetDelta(targets: readonly string[]): PackedRecord {
    const recs = targets.map((t) => this.confirmed.get(t) ?? this.pending.find((p) => p.id === t)!.record);
    return recs.length === 1 ? recs[0] : packRecord(mergeRecords(recs));
  }

  /** Sends pending actions in order; an undo waits until its targets are sequenced. */
  private flush(): void {
    for (const p of this.pending) {
      if (p.sent) continue;
      if (p.op !== null) {
        p.sent = true;
        this.opts.send(p.op);
        continue;
      }
      if (!p.targets.every((t) => this.confirmed.has(t))) return;
      p.delta = this.targetDelta(p.targets);
      p.sent = true;
      for (const t of p.targets) this.confirmed.delete(t);
      this.opts.send({ id: p.id, author: this.author, tool: "undo", targets: p.targets, delta: p.delta });
    }
  }
}
