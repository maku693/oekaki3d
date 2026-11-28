// Prints the cost of one mode B rollback for typical and worst-case brushes.
import { BENCH_CASES, benchRollback, formatBench } from "../src/sim/bench.ts";

benchRollback(BENCH_CASES[0], 3); // warm up the JIT
console.log(formatBench(BENCH_CASES.map((c) => benchRollback(c))));
