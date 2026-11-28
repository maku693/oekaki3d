// Summaries for the on-device performance run (canvas 128^3 vs 256^3).

/** One rendered frame during a scenario. Times in ms. */
export interface FrameSample {
  /** Time since the previous frame started (what the user sees). */
  interval: number;
  /** Main-thread work inside the frame: stroke apply, remesh, render submit. */
  work: number;
  apply: number;
  mesh: number;
}

export interface PerfRow {
  edge: number;
  scene: string;
  frames: number;
  fps: number;
  /** 95th percentile and worst frame interval. */
  p95: number;
  worst: number;
  workAvg: number;
  applyAvg: number;
  meshAvg: number;
  meshMax: number;
  triangles: number;
  bricks: number;
}

const percentile = (xs: number[], p: number): number => {
  if (xs.length === 0) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

export function summarize(edge: number, scene: string, samples: FrameSample[], triangles: number, bricks: number): PerfRow {
  // The first interval spans the scenario's setup; leave it out.
  const s = samples.slice(1);
  const total = s.reduce((a, f) => a + f.interval, 0);
  return {
    edge, scene, frames: s.length,
    fps: total > 0 ? (s.length * 1000) / total : 0,
    p95: percentile(s.map((f) => f.interval), 0.95),
    worst: Math.max(0, ...s.map((f) => f.interval)),
    workAvg: mean(s.map((f) => f.work)),
    applyAvg: mean(s.map((f) => f.apply)),
    meshAvg: mean(s.map((f) => f.mesh)),
    meshMax: Math.max(0, ...s.map((f) => f.mesh)),
    triangles, bricks,
  };
}

const n = (v: number, w: number, d = 1): string => v.toFixed(d).padStart(w);

/** Monospace table. Kana take two columns, so scene names are padded by hand. */
export function formatPerf(rows: readonly PerfRow[], firstMesh: ReadonlyArray<{ edge: number; ms: number; triangles: number }>): string {
  const lines: string[] = [];
  for (const m of firstMesh) lines.push(`${m.edge}³ 最初のメッシュ化 ${m.ms.toFixed(0)}ms  三角形 ${m.triangles.toLocaleString()}`);
  if (firstMesh.length > 0) lines.push("");
  lines.push("辺   場面            fps  p95ms 最悪ms 処理ms 適用ms メッシュms(最大) 三角形");
  for (const r of rows) {
    lines.push(
      `${String(r.edge).padStart(3)}  ${r.scene}${n(r.fps, 5, 0)} ${n(r.p95, 6)} ${n(r.worst, 6)} ${n(r.workAvg, 6)} ${n(r.applyAvg, 6)} ` +
      `${n(r.meshAvg, 5)}(${n(r.meshMax, 5)}) ${String(r.triangles).padStart(7)}`,
    );
  }
  return lines.join("\n");
}
