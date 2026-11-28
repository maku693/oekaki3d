import { runNetwork } from "./network.ts";
import { runPermutation } from "./permutation.ts";

export const SUITE_SEEDS = [1, 2, 3, 4, 5];

export interface SuiteResult {
  /** Final hash per seed and scenario; "DIVERGED" if replicas disagreed. */
  permutation: Record<number, string>;
  network: Record<number, string>;
}

/** Runs every scenario. Node and each browser must return identical results. */
export function runSuite(seeds: readonly number[] = SUITE_SEEDS): SuiteResult {
  const result: SuiteResult = { permutation: {}, network: {} };
  for (const seed of seeds) {
    const p = runPermutation(seed);
    result.permutation[seed] = p.converged ? p.hashes[0] : "DIVERGED";
    const n = runNetwork(seed);
    result.network[seed] = n.converged ? n.hashes[0].hash : "DIVERGED";
  }
  return result;
}
