import {
  BRICK_HALF,
  BRICK_MASK,
  BRICK_SHIFT,
  BRICK_VOLUME,
} from "./constants.ts";
import { forEachVoxel } from "./brush.ts";
import type { Op } from "./op.ts";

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

  constructor(options: FieldOptions = {}) {
    this.clampOnWrite = options.clampOnWrite;
  }

  add(x: number, y: number, z: number, delta: number, record?: DeltaRecord): void {
    const key = brickKey(x >> BRICK_SHIFT, y >> BRICK_SHIFT, z >> BRICK_SHIFT);
    let b = this.bricks.get(key);
    if (b === undefined) {
      b = new Int32Array(BRICK_VOLUME);
      this.bricks.set(key, b);
    }
    const i = localIndex(x, y, z);
    const c = this.clampOnWrite;
    const before = b[i];
    // Int32Array stores wrap modulo 2^32.
    b[i] = c === undefined ? before + delta : Math.max(c.min, Math.min(c.max, before + delta));
    if (record !== undefined && b[i] !== before) {
      let r = record.get(key);
      if (r === undefined) {
        r = new Int32Array(BRICK_VOLUME);
        record.set(key, r);
      }
      r[i] += b[i] - before;
    }
  }

  get(x: number, y: number, z: number): number {
    const b = this.bricks.get(brickKey(x >> BRICK_SHIFT, y >> BRICK_SHIFT, z >> BRICK_SHIFT));
    return b === undefined ? 0 : b[localIndex(x, y, z)];
  }

  /** Applies `op`; with `record`, also accumulates the change actually made. */
  applyOp(op: Op, record?: DeltaRecord): void {
    forEachVoxel(op, (x, y, z, d) => this.add(x, y, z, d, record));
  }

  /** Adds `scale` times a recorded change (scale -1 takes it back). */
  applyRecord(record: DeltaRecord, scale: 1 | -1): void {
    const c = this.clampOnWrite;
    for (const [key, r] of record) {
      let b = this.bricks.get(key);
      if (b === undefined) {
        b = new Int32Array(BRICK_VOLUME);
        this.bricks.set(key, b);
      }
      for (let i = 0; i < BRICK_VOLUME; i++) {
        if (r[i] === 0) continue;
        const v = b[i] + scale * r[i];
        b[i] = c === undefined ? v : Math.max(c.min, Math.min(c.max, v));
      }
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
