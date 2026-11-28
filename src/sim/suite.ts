import { runNetwork } from "./network.ts";
import { runPermutation } from "./permutation.ts";
import { runSequenced } from "./sequenced.ts";

export const SUITE_SEEDS = [1, 2, 3, 4, 5];

export interface SuiteResult {
  /** Final hash per seed and scenario; "DIVERGED" if replicas disagreed. */
  permutation: Record<number, string>;
  network: Record<number, string>;
  /** Sync mode B: rollback, smoothing, mirror, undo by value, late joiner. */
  sequenced: Record<number, string>;
}

/** Runs every scenario. Node and each browser must return identical results. */
export function runSuite(seeds: readonly number[] = SUITE_SEEDS): SuiteResult {
  const result: SuiteResult = { permutation: {}, network: {}, sequenced: {} };
  for (const seed of seeds) {
    const p = runPermutation(seed);
    result.permutation[seed] = p.converged ? p.hashes[0] : "DIVERGED";
    const n = runNetwork(seed);
    result.network[seed] = n.converged ? n.hashes[0].hash : "DIVERGED";
    const q = runSequenced(seed);
    result.sequenced[seed] = q.converged ? q.hashes[0].hash : "DIVERGED";
  }
  return result;
}
