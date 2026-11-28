import type { FieldOptions } from "../core/field.ts";
import { Field } from "../core/field.ts";
import type { Op } from "../core/op.ts";
import { Replica } from "../core/replica.ts";
import { randomOp, randomStroke, type ToolMix } from "./gen.ts";
import { mulberry32, randInt, shuffled } from "./rng.ts";

export interface PermutationOptions {
  ops: number;
  replicas: number;
  /** Probability that each delivery is followed by a duplicate later on. */
  duplicateRate: number;
  field?: FieldOptions;
  /** Also generate smooth and mirrored strokes (default: draw only, as in M0). */
  mix?: ToolMix;
}

export const DEFAULT_PERMUTATION: PermutationOptions = { ops: 120, replicas: 4, duplicateRate: 0.2 };

export interface PermutationResult {
  hashes: string[];
  converged: boolean;
}

/** Each replica gets the same ops in its own shuffled order, with duplicates. */
export function runPermutation(seed: number, opts: PermutationOptions = DEFAULT_PERMUTATION): PermutationResult {
  const rng = mulberry32(seed);
  const ops: Op[] = [];
  for (let i = 0; i < opts.ops; i++) {
    const id = `op${i}`, author = `user${i % 4}`;
    ops.push(opts.mix === undefined ? randomOp(rng, id, author) : randomStroke(rng, id, author, opts.mix));
  }

  const hashes: string[] = [];
  for (let r = 0; r < opts.replicas; r++) {
    const deliveries = shuffled(rng, ops);
    for (const op of ops) {
      if (rng() < opts.duplicateRate) deliveries.splice(randInt(rng, 0, deliveries.length), 0, op);
    }
    const replica = new Replica(new Field(opts.field));
    for (const op of deliveries) replica.apply(op);
    hashes.push(replica.hash());
  }
  return { hashes, converged: hashes.every((h) => h === hashes[0]) };
}
