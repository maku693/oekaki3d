import { packedBytes, type PackedRecord } from "../core/field.ts";
import type { Op } from "../core/op.ts";

/**
 * One undoable stroke. Mode A undoes with inverse ops (record is null);
 * mode B subtracts the packed record of what the stroke actually changed.
 */
export interface HistoryEntry {
  readonly ops: readonly Op[];
  readonly record: PackedRecord | null;
  /** Approximate memory held by this entry. */
  readonly bytes: number;
}

/** Undo stack bounded by entry count and by total size; drops the oldest first. */
export class UndoHistory {
  private readonly entries: HistoryEntry[] = [];
  private total = 0;
  readonly maxEntries: number;
  readonly maxBytes: number;

  constructor(maxEntries: number, maxBytes: number) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  push(ops: readonly Op[], record: PackedRecord | null): void {
    let bytes = 0;
    for (const op of ops) bytes += op.stamps.length * 8;
    if (record !== null) bytes += packedBytes(record);
    this.entries.push({ ops, record, bytes });
    this.total += bytes;
    // Always keep the newest entry, even if it alone exceeds the budget.
    while (this.entries.length > this.maxEntries || (this.total > this.maxBytes && this.entries.length > 1)) {
      this.total -= this.entries.shift()!.bytes;
    }
  }

  pop(): HistoryEntry | undefined {
    const e = this.entries.pop();
    if (e !== undefined) this.total -= e.bytes;
    return e;
  }

  clear(): void {
    this.entries.length = 0;
    this.total = 0;
  }

  get length(): number {
    return this.entries.length;
  }

  get bytes(): number {
    return this.total;
  }
}
