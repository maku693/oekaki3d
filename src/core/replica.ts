import { Field } from "./field.ts";
import type { Op } from "./op.ts";

/**
 * One copy of the model. Applying ops in any order converges as long as
 * each op is applied exactly once, which this class enforces by id.
 */
export class Replica {
  readonly field: Field;
  private readonly applied = new Set<string>();

  constructor(field: Field = new Field()) {
    this.field = field;
  }

  /** Applies `op` unless already applied. Returns whether it was applied. */
  apply(op: Op): boolean {
    if (this.applied.has(op.id)) return false;
    this.field.applyOp(op);
    this.applied.add(op.id);
    return true;
  }

  hasApplied(id: string): boolean {
    return this.applied.has(id);
  }

  get appliedCount(): number {
    return this.applied.size;
  }

  hash(): string {
    return this.field.hash();
  }
}
