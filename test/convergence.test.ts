import assert from "node:assert/strict";
import { test } from "node:test";
import { runNetwork } from "../src/sim/network.ts";
import { DEFAULT_PERMUTATION, runPermutation } from "../src/sim/permutation.ts";
import { runSuite, SUITE_SEEDS } from "../src/sim/suite.ts";

for (const seed of SUITE_SEEDS) {
  test(`shuffled delivery with duplicates converges (seed ${seed})`, () => {
    const r = runPermutation(seed);
    assert.ok(r.converged, `hashes differ: ${r.hashes.join(" ")}`);
  });

  test(`relay network with latency, duplicates, undo and a late joiner converges (seed ${seed})`, () => {
    const r = runNetwork(seed);
    assert.ok(r.converged, JSON.stringify(r.hashes));
    assert.ok(r.undos > 0, "scenario should exercise undo");
    assert.ok(r.lateJoinSnapshotSeq > 0, "late joiner should start from a non-empty snapshot");
    assert.equal(r.hashes.length, 6); // 4 clients + late joiner + relay
  });
}

test("negative control: clamping on write makes the same scenario diverge", () => {
  // If this ever passes as converged, the harness has stopped detecting
  // order dependence and the tests above prove nothing.
  let diverged = 0;
  for (const seed of SUITE_SEEDS) {
    const r = runPermutation(seed, { ...DEFAULT_PERMUTATION, field: { clampOnWrite: { min: -300_000, max: 300_000 } } });
    if (!r.converged) diverged++;
  }
  assert.equal(diverged, SUITE_SEEDS.length);
});

test("golden hashes: results are stable across runs, versions and engines", () => {
  // Regenerate only for an intentional change to the brush or op format:
  //   node -e "import('./src/sim/suite.ts').then(m => console.log(JSON.stringify(m.runSuite([1]))))"
  const r = runSuite([1]);
  assert.deepEqual(r, GOLDEN);
});

const GOLDEN = { permutation: { 1: "40283a04ec7545d4" }, network: { 1: "e56eb915076e9f7d" }, sequenced: { 1: "1dd7b7c2e47a2344" } };
