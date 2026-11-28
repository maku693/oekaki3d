import {
  BRICK,
  BRICK_HALF,
  BRICK_MASK,
  BRICK_SHIFT,
  BRICK_VOLUME,
} from "./constants.ts";
import { forEachVoxel, type VoxelBounds } from "./brush.ts";
import type { Op } from "./op.ts";
import { smoothOp } from "./smooth.ts";

const BRICK_SPAN = 2 * BRICK_HALF;
const SNAPSHOT_MAGIC = 0x31564b4f; // "OKV1" little-endian

export function brickKey(bx: number, by: number, bz: number): number {
  return ((bx + BRICK_HALF) * BRICK_SPAN + (by + BRICK_HALF)) * BRICK_SPAN + (bz + BRICK_HALF);
}

/** Inverse of brickKey: [bx, by, bz]. */
export function brickCoords(key: number): [number, number, number] {
  const bz = (key % BRICK_SPAN) - BRICK_HALF;
  const rest = Math.floor(key / BRICK_SPAN);
  return [Math.floor(rest / BRICK_SPAN) - BRICK_HALF, (rest % BRICK_SPAN) - BRICK_HALF, bz];
}

/**
 * The change an edit actually made, per voxel, keyed like Field.bricks.
 * Under a write clamp this can be smaller than what the op asked for, so
 * subtracting the record (not applying the inverse op) is what restores
 * the previous state.
 */
export type DeltaRecord = Map<number, Int32Array>;

/**
 * A DeltaRecord packed for keeping in history. Each brick stores either
 * just its changed voxels (index + delta, 6 bytes each) or, when that would
 * be larger, the whole brick (16 KB).
 */
export interface PackedBrick {
  readonly key: number;
  /** Voxel indices within the brick, or null when `delta` is the whole brick. */
  readonly index: Uint16Array | null;
  readonly delta: Int32Array;
}
export type PackedRecord = readonly PackedBrick[];

const SPARSE_LIMIT = Math.floor((BRICK_VOLUME * 4) / 6);

export function packRecord(record: DeltaRecord): PackedRecord {
  const out: PackedBrick[] = [];
  for (const [key, r] of record) {
    let n = 0;
    for (let i = 0; i < BRICK_VOLUME; i++) if (r[i] !== 0) n++;
    if (n === 0) continue;
    if (n >= SPARSE_LIMIT) {
      out.push({ key, index: null, delta: r.slice() });
      continue;
    }
    const index = new Uint16Array(n);
    const delta = new Int32Array(n);
    for (let i = 0, j = 0; i < BRICK_VOLUME; i++) {
      if (r[i] !== 0) {
        index[j] = i;
        delta[j++] = r[i];
      }
    }
    out.push({ key, index, delta });
  }
  return out;
}

export function packedBytes(record: PackedRecord): number {
  let bytes = 0;
  for (const b of record) bytes += b.delta.byteLength + (b.index?.byteLength ?? 0);
  return bytes;
}

function localIndex(x: number, y: number, z: number): number {
  return ((z & BRICK_MASK) << (2 * BRICK_SHIFT)) | ((y & BRICK_MASK) << BRICK_SHIFT) | (x & BRICK_MASK);
}

function isZero(b: Int32Array): boolean {
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false;
  return true;
}

export interface WriteClamp {
  readonly min: number;
  readonly max: number;
}

export interface FieldOptions {
  /**
   * Clamps each voxel on write. This makes the result depend on application
   * order, so it is only valid when every replica applies ops in the same
   * order (sync mode B), or as a negative control in tests.
   */
  clampOnWrite?: WriteClamp;
}

/**
 * Sparse voxel field of int32 accumulators, allocated in 16^3 bricks on
 * first touch. Values are never clamped on write: wrap-around int32
 * addition stays commutative and associative, so any order converges.
 * Clamping belongs at display time.
 */
export class Field {
  readonly bricks = new Map<number, Int32Array>();
  readonly clampOnWrite: WriteClamp | undefined;
  // One-entry caches: consecutive voxels of a stamp mostly share a brick.
  // Bricks are never removed from the map, so a cached brick stays valid.
  private lastKey = -1;
  private lastBrick: Int32Array = new Int32Array(0);
  private lastRecord: DeltaRecord | undefined;
  private lastRecordKey = -1;
  private lastRecordBrick: Int32Array = new Int32Array(0);

  constructor(options: FieldOptions = {}) {
    this.clampOnWrite = options.clampOnWrite;
  }

  add(x: number, y: number, z: number, delta: number, record?: DeltaRecord): void {
    const key = brickKey(x >> BRICK_SHIFT, y >> BRICK_SHIFT, z >> BRICK_SHIFT);
    this.addAt(key, this.brickFor(key), localIndex(x, y, z), delta, record);
  }

  get(x: number, y: number, z: number): number {
    const key = brickKey(x >> BRICK_SHIFT, y >> BRICK_SHIFT, z >> BRICK_SHIFT);
    if (key === this.lastKey) return this.lastBrick[localIndex(x, y, z)];
    const b = this.bricks.get(key);
    if (b === undefined) return 0;
    this.lastKey = key;
    this.lastBrick = b;
    return b[localIndex(x, y, z)];
  }

  /** Applies `op`; with `record`, also accumulates the change actually made. */
  applyOp(op: Op, record?: DeltaRecord): void {
    if (op.tool === "smooth") smoothOp(this, op, record);
    else forEachVoxel(op, (x, y, z, d) => this.add(x, y, z, d, record));
  }

  /**
   * Adds `scale` times a recorded change (scale -1 takes it back). With
   * `out`, also accumulates the change this actually made.
   */
  applyRecord(record: DeltaRecord, scale: 1 | -1, out?: DeltaRecord): void {
    for (const [key, r] of record) {
      const b = this.brickFor(key);
      for (let i = 0; i < BRICK_VOLUME; i++) if (r[i] !== 0) this.addAt(key, b, i, scale * r[i], out);
    }
  }

  /** Same as applyRecord, for a packed record. */
  applyPacked(record: PackedRecord, scale: 1 | -1, out?: DeltaRecord): void {
    for (const { key, index, delta } of record) {
      const b = this.brickFor(key);
      if (index === null) {
        for (let i = 0; i < BRICK_VOLUME; i++) if (delta[i] !== 0) this.addAt(key, b, i, scale * delta[i], out);
      } else {
        for (let j = 0; j < index.length; j++) this.addAt(key, b, index[j], scale * delta[j], out);
      }
    }
  }

  private brickFor(key: number): Int32Array {
    if (key === this.lastKey) return this.lastBrick;
    let b = this.bricks.get(key);
    if (b === undefined) {
      b = new Int32Array(BRICK_VOLUME);
      this.bricks.set(key, b);
    }
    this.lastKey = key;
    this.lastBrick = b;
    return b;
  }

  private addAt(key: number, b: Int32Array, i: number, delta: number, record: DeltaRecord | undefined): void {
    const c = this.clampOnWrite;
    const before = b[i];
    // Int32Array stores wrap modulo 2^32.
    b[i] = c === undefined ? before + delta : Math.max(c.min, Math.min(c.max, before + delta));
    if (record !== undefined && b[i] !== before) {
      if (record !== this.lastRecord || key !== this.lastRecordKey) {
        let r = record.get(key);
        if (r === undefined) {
          r = new Int32Array(BRICK_VOLUME);
          record.set(key, r);
        }
        this.lastRecord = record;
        this.lastRecordKey = key;
        this.lastRecordBrick = r;
      }
      this.lastRecordBrick[i] += b[i] - before;
    }
  }

  /** Bricks holding any non-zero voxel, sorted by key. An all-zero brick
   *  and a missing brick are the same state. */
  canonicalBricks(): Array<[number, Int32Array]> {
    const out: Array<[number, Int32Array]> = [];
    for (const entry of this.bricks) if (!isZero(entry[1])) out.push(entry);
    out.sort((a, b) => a[0] - b[0]);
    return out;
  }

  /** 64-bit content hash over the canonical state (two 32-bit lanes). */
  hash(): string {
    const bricks = this.canonicalBricks();
    let h1 = 0x811c9dc5 | 0;
    let h2 = 0x9747b28c | 0;
    const mix = (w: number): void => {
      h1 = Math.imul(h1 ^ w, 0x01000193);
      h2 = Math.imul(h2 ^ w, 0x5bd1e995);
      h2 ^= h2 >>> 13;
    };
    mix(bricks.length);
    for (const [key, b] of bricks) {
      mix(key);
      for (let i = 0; i < b.length; i++) mix(b[i]);
    }
    const hex = (h: number): string => (h >>> 0).toString(16).padStart(8, "0");
    return hex(h1) + hex(h2);
  }

  /** Little-endian binary snapshot of the canonical state. */
  serialize(): Uint8Array {
    const bricks = this.canonicalBricks();
    const bytes = new Uint8Array(8 + bricks.length * (4 + BRICK_VOLUME * 4));
    const view = new DataView(bytes.buffer);
    view.setUint32(0, SNAPSHOT_MAGIC, true);
    view.setUint32(4, bricks.length, true);
    let p = 8;
    for (const [key, b] of bricks) {
      view.setUint32(p, key, true);
      p += 4;
      for (let i = 0; i < BRICK_VOLUME; i++, p += 4) view.setInt32(p, b[i], true);
    }
    return bytes;
  }

  static deserialize(bytes: Uint8Array, options: FieldOptions = {}): Field {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 8 || view.getUint32(0, true) !== SNAPSHOT_MAGIC) {
      throw new Error("not a field snapshot");
    }
    const count = view.getUint32(4, true);
    if (bytes.byteLength !== 8 + count * (4 + BRICK_VOLUME * 4)) {
      throw new Error("truncated field snapshot");
    }
    const field = new Field(options);
    let p = 8;
    for (let n = 0; n < count; n++) {
      const key = view.getUint32(p, true);
      p += 4;
      const b = new Int32Array(BRICK_VOLUME);
      for (let i = 0; i < BRICK_VOLUME; i++, p += 4) b[i] = view.getInt32(p, true);
      field.bricks.set(key, b);
    }
    return field;
  }
}

/** Voxel bounds covering whole bricks with these keys, or null if none. */
export function brickBounds(keys: Iterable<number>): VoxelBounds | null {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const key of keys) {
    const [bx, by, bz] = brickCoords(key);
    x0 = Math.min(x0, bx * BRICK); y0 = Math.min(y0, by * BRICK); z0 = Math.min(z0, bz * BRICK);
    x1 = Math.max(x1, bx * BRICK + BRICK - 1); y1 = Math.max(y1, by * BRICK + BRICK - 1); z1 = Math.max(z1, bz * BRICK + BRICK - 1);
  }
  return x0 > x1 ? null : { x0, y0, z0, x1, y1, z1 };
}

/** Per-voxel sum of several records (packed or not), as one record. */
export function mergeRecords(records: ReadonlyArray<DeltaRecord | PackedRecord>): DeltaRecord {
  const out: DeltaRecord = new Map();
  const target = (key: number): Int32Array => {
    let r = out.get(key);
    if (r === undefined) {
      r = new Int32Array(BRICK_VOLUME);
      out.set(key, r);
    }
    return r;
  };
  for (const rec of records) {
    if (rec instanceof Map) {
      for (const [key, r] of rec) {
        const t = target(key);
        for (let i = 0; i < BRICK_VOLUME; i++) t[i] += r[i];
      }
    } else {
      for (const { key, index, delta } of rec) {
        const t = target(key);
        if (index === null) for (let i = 0; i < BRICK_VOLUME; i++) t[i] += delta[i];
        else for (let j = 0; j < index.length; j++) t[index[j]] += delta[j];
      }
    }
  }
  return out;
}
