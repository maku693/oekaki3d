import * as THREE from "three";
import { opBounds } from "../core/brush.ts";
import { BRICK, BRICK_SHIFT, SUB } from "../core/constants.ts";
import { brickCoords, brickKey, Field, packRecord, type DeltaRecord, type PackedRecord } from "../core/field.ts";
import { mirrorStamps } from "../core/mirror.ts";
import { inverseOf, parseOp, type Op, type Sign, type Tool } from "../core/op.ts";
import { brickSampler, fieldOptionsFor, ISO, type Sampler, type SyncMode } from "../sculpt/display.ts";
import { UndoHistory } from "../sculpt/history.ts";
import { seedStroke, type CanvasHalf } from "../sculpt/seed.ts";
import { formatPerf, summarize, type FrameSample, type PerfRow } from "./perf.ts";
import { affectedBricks, meshBrick } from "../sculpt/mesher.ts";
import { pick, type Hit } from "../sculpt/pick.ts";
import { BENCH_CASES, benchRollback, formatBench, type BenchResult } from "../sim/bench.ts";

// The sculptable canvas is a cube of voxels [-half, half): 128^3 by
// default, 256^3 to check performance at that size.
let canvasHalf: CanvasHalf = 64;
let PICK_MIN = -canvasHalf;
let PICK_MAX = canvasHalf - 1;
/** A stroke this young is taken back when a second finger lands (pinch). */
const PINCH_GRACE_MS = 300;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ---------------------------------------------------------------- three.js

const canvas = $<HTMLCanvasElement>("view");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1d1f23);
const camera = new THREE.PerspectiveCamera(40, 1, 0.5, 2000);
scene.add(camera);
scene.add(new THREE.HemisphereLight(0xffffff, 0x404048, 1.2));
const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
keyLight.position.set(60, 80, 100);
camera.add(keyLight);

let canvasBox = new THREE.Box3Helper(
  new THREE.Box3(new THREE.Vector3(PICK_MIN, PICK_MIN, PICK_MIN), new THREE.Vector3(PICK_MAX, PICK_MAX, PICK_MAX)),
  0x3a3f47,
);
scene.add(canvasBox);

const clay = new THREE.MeshStandardMaterial({ color: 0xc8b6a2, roughness: 0.75, metalness: 0 });
const cursor = new THREE.Mesh(
  new THREE.SphereGeometry(1, 24, 16),
  new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, opacity: 0.35, depthTest: false }),
);
cursor.visible = false;
scene.add(cursor);
/** Where the mirrored half of the stroke lands. */
const mirrorCursor = cursor.clone();
mirrorCursor.material = (cursor.material as THREE.MeshBasicMaterial).clone();
(mirrorCursor.material as THREE.MeshBasicMaterial).opacity = 0.18;
scene.add(mirrorCursor);

// ---------------------------------------------------------------- camera

/** Orbit camera: spherical coordinates around a target point. */
const view = { target: new THREE.Vector3(), distance: 160, theta: 0, phi: 1.3 };

function placeCamera(): void {
  const s = Math.sin(view.phi);
  camera.position.set(
    view.target.x + view.distance * s * Math.sin(view.theta),
    view.target.y + view.distance * Math.cos(view.phi),
    view.target.z + view.distance * s * Math.cos(view.theta),
  );
  camera.lookAt(view.target);
}

function orbit(dx: number, dy: number): void {
  view.theta -= dx * 0.008;
  view.phi = Math.max(0.05, Math.min(Math.PI - 0.05, view.phi - dy * 0.008));
}

function zoom(factor: number): void {
  const k = canvasHalf / 64;
  view.distance = Math.max(30 * k, Math.min(600 * k, view.distance * factor));
}

function pan(dx: number, dy: number): void {
  // One screen pixel at the target's depth, in world units.
  const unit = (2 * view.distance * Math.tan((camera.fov * Math.PI) / 360)) / canvas.clientHeight;
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
  view.target.addScaledVector(right, -dx * unit).addScaledVector(up, dy * unit);
}

const BASE_FOV = 40; // degrees across the narrower side of the screen

function resize(): void {
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  camera.aspect = canvas.clientWidth / canvas.clientHeight;
  // On a portrait screen, widen the vertical angle so the narrow width
  // still spans BASE_FOV and the model is not cropped at the sides.
  const half = (BASE_FOV * Math.PI) / 360;
  camera.fov = camera.aspect >= 1 ? BASE_FOV : (360 / Math.PI) * Math.atan(Math.tan(half) / camera.aspect);
  camera.updateProjectionMatrix();
}
window.addEventListener("resize", resize);
resize();

// ---------------------------------------------------------------- state

let mode: SyncMode = "A";
let field = new Field(fieldOptionsFor(mode));
type Brush = "add" | "carve" | "smooth";
let brush: Brush = "add";
let mirror = false;
let altHeld = false;
let radius = 8; // voxels
let strength = 384;
const clientId = Math.random().toString(36).slice(2, 8);
let opCounter = 0;

/** Undo history: up to 100 strokes and 64 MB, oldest dropped first. */
const history = new UndoHistory(100, 64 * 1024 * 1024);

interface Stroke {
  pointerId: number;
  startedAt: number;
  ops: Op[];
  record: DeltaRecord | null;
  pending: number[];
  last: THREE.Vector3 | null;
}
let stroke: Stroke | null = null;

/**
 * Copy-on-write snapshot of bricks as they were before the current stroke.
 * Picking during a stroke reads this, so the brush follows the surface the
 * stroke started on instead of climbing onto material it just added.
 */
const strokeBase = new Map<number, Int32Array | null>();

const meshes = new Map<number, THREE.Mesh>();
const dirty = new Map<number, [number, number, number]>();

const stats = { opsApplied: 0, frames: 0, lastReport: performance.now(), maxApplyMs: 0, maxMeshMs: 0 };
/** Apply and mesh time spent in the current frame (for the performance run). */
const frameCost = { apply: 0, mesh: 0 };

/** Alt flips add and carve; smoothing has no opposite. */
function sign(): Sign {
  if (brush === "smooth") return 1;
  const s: Sign = brush === "add" ? 1 : -1;
  return altHeld ? (-s as Sign) : s;
}
const tool = (): Tool => (brush === "smooth" ? "smooth" : "draw");

// ---------------------------------------------------------------- field edits

function markDirty(b: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): void {
  const a = affectedBricks(b);
  for (let z = a.bz0; z <= a.bz1; z++)
    for (let y = a.by0; y <= a.by1; y++)
      for (let x = a.bx0; x <= a.bx1; x++) dirty.set(brickKey(x, y, z), [x, y, z]);
}

function applyOp(op: Op, record?: DeltaRecord): void {
  const b = opBounds(op);
  if (b === null) return;
  if (stroke !== null) {
    for (let z = b.z0 >> BRICK_SHIFT; z <= b.z1 >> BRICK_SHIFT; z++)
      for (let y = b.y0 >> BRICK_SHIFT; y <= b.y1 >> BRICK_SHIFT; y++)
        for (let x = b.x0 >> BRICK_SHIFT; x <= b.x1 >> BRICK_SHIFT; x++) {
          const key = brickKey(x, y, z);
          if (!strokeBase.has(key)) strokeBase.set(key, field.bricks.get(key)?.slice() ?? null);
        }
  }
  const t0 = performance.now();
  field.applyOp(op, record);
  const applied = performance.now() - t0;
  stats.maxApplyMs = Math.max(stats.maxApplyMs, applied);
  frameCost.apply += applied;
  stats.opsApplied++;
  markDirty(b);
}

/** Takes back a stroke's effect (undo, or a cancelled pinch). */
function revert(ops: readonly Op[], record: PackedRecord | null, idSuffix: string): void {
  if (record === null) {
    for (let i = ops.length - 1; i >= 0; i--) applyOp(inverseOf(ops[i], `${ops[i].id}${idSuffix}`));
    return;
  }
  field.applyPacked(record, -1);
  for (const { key } of record) {
    const [bx, by, bz] = brickCoords(key);
    markDirty({ x0: bx * BRICK, y0: by * BRICK, z0: bz * BRICK, x1: bx * BRICK + BRICK - 1, y1: by * BRICK + BRICK - 1, z1: bz * BRICK + BRICK - 1 });
  }
}

function newOp(fields: { tool: Tool; sign: Sign; strength: number; radius: number; stamps: number[] }): Op {
  return parseOp({ id: `${clientId}:${opCounter++}`, author: clientId, ...fields });
}

function remesh(): void {
  if (dirty.size === 0) return;
  const t0 = performance.now();
  const sample = brickSampler((key) => field.bricks.get(key));
  for (const [key, [x, y, z]] of dirty) {
    const m = meshBrick(sample, x, y, z);
    const old = meshes.get(key);
    if (old !== undefined) {
      old.geometry.dispose();
      scene.remove(old);
      meshes.delete(key);
    }
    if (m === null) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
    g.setIndex(new THREE.BufferAttribute(m.indices, 1));
    const mesh = new THREE.Mesh(g, clay);
    scene.add(mesh);
    meshes.set(key, mesh);
  }
  dirty.clear();
  const meshed = performance.now() - t0;
  stats.maxMeshMs = Math.max(stats.maxMeshMs, meshed);
  frameCost.mesh += meshed;
}

function reset(): void {
  stroke = null;
  strokeBase.clear();
  history.clear();
  for (const m of meshes.values()) {
    m.geometry.dispose();
    scene.remove(m);
  }
  meshes.clear();
  dirty.clear();
  field = new Field(fieldOptionsFor(mode));
  applyOp(newOp({ tool: "draw", sign: 1, strength: 1024, ...seedStroke(canvasHalf) }));
}

function setCanvas(half: CanvasHalf): void {
  canvasHalf = half;
  PICK_MIN = -half;
  PICK_MAX = half - 1;
  scene.remove(canvasBox);
  canvasBox.dispose();
  canvasBox = new THREE.Box3Helper(
    new THREE.Box3(new THREE.Vector3(PICK_MIN, PICK_MIN, PICK_MIN), new THREE.Vector3(PICK_MAX, PICK_MAX, PICK_MAX)),
    0x3a3f47,
  );
  scene.add(canvasBox);
  view.target.set(0, 0, 0);
  view.distance = 160 * (half / 64);
  $("size128").setAttribute("aria-pressed", String(half === 64));
  $("size256").setAttribute("aria-pressed", String(half === 128));
  reset();
}

function undo(): void {
  if (stroke !== null) return;
  const entry = history.pop();
  if (entry !== undefined) revert(entry.ops, entry.record, "~undo");
}

// ---------------------------------------------------------------- picking and strokes

const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();

function rayAt(clientX: number, clientY: number): THREE.Ray {
  const r = canvas.getBoundingClientRect();
  ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  return raycaster.ray;
}

function pickWith(sample: Sampler, ray: THREE.Ray): Hit | null {
  const o = ray.origin, d = ray.direction;
  return pick(sample, { ox: o.x, oy: o.y, oz: o.z, dx: d.x, dy: d.y, dz: d.z }, PICK_MIN, PICK_MAX);
}

const liveSampler = (): Sampler => brickSampler((key) => field.bricks.get(key));
const strokeSampler = (): Sampler =>
  brickSampler((key) => (strokeBase.has(key) ? strokeBase.get(key) ?? undefined : field.bricks.get(key)));

const q8 = (v: number): number => Math.max(PICK_MIN * SUB, Math.min(PICK_MAX * SUB, Math.round(v * SUB)));

function addStamps(s: Stroke, p: THREE.Vector3): void {
  const spacing = Math.max(0.5, radius * 0.15);
  if (s.last === null) {
    s.pending.push(q8(p.x), q8(p.y), q8(p.z));
    s.last = p.clone();
    return;
  }
  const dist = s.last.distanceTo(p);
  const n = Math.floor(dist / spacing);
  if (n === 0) return;
  const from = s.last.clone();
  for (let i = 1; i <= n; i++) {
    const q = from.clone().lerp(p, (i * spacing) / dist);
    s.pending.push(q8(q.x), q8(q.y), q8(q.z));
    s.last = q;
  }
}

function flushStroke(): void {
  if (stroke === null || stroke.pending.length === 0) return;
  const stamps = mirror ? mirrorStamps(stroke.pending) : stroke.pending;
  const op = newOp({ tool: tool(), sign: sign(), strength, radius: radius * SUB, stamps });
  stroke.pending = [];
  stroke.ops.push(op);
  applyOp(op, stroke.record ?? undefined);
}

function startStroke(pointerId: number, hit: Hit): void {
  stroke = { pointerId, startedAt: performance.now(), ops: [], record: mode === "B" ? new Map() : null, pending: [], last: null };
  addStamps(stroke, new THREE.Vector3(hit.x, hit.y, hit.z));
}

function endStroke(): void {
  if (stroke === null) return;
  flushStroke();
  if (stroke.ops.length > 0) history.push(stroke.ops, stroke.record === null ? null : packRecord(stroke.record));
  stroke = null;
  strokeBase.clear();
}

/** Takes back a stroke that was really the first finger of a pinch. */
function cancelStroke(): void {
  if (stroke === null) return;
  const { ops, record } = stroke;
  stroke = null;
  strokeBase.clear();
  revert(ops, record === null ? null : packRecord(record), "~cancel");
}

let hoverValue: number | null = null;

const BRUSH_COLOR: Record<"add" | "carve" | "smooth", number> = { add: 0x8ab4f8, carve: 0xf28b82, smooth: 0x81c995 };

function hideCursor(): void {
  cursor.visible = false;
  mirrorCursor.visible = false;
}

function updateCursor(hit: Hit | null, ray: THREE.Ray): void {
  cursor.visible = hit !== null;
  mirrorCursor.visible = hit !== null && mirror;
  hoverValue = null;
  if (hit === null) return;
  cursor.position.set(hit.x, hit.y, hit.z);
  cursor.scale.setScalar(radius);
  mirrorCursor.position.set(-hit.x, hit.y, hit.z);
  mirrorCursor.scale.setScalar(radius);
  const color = BRUSH_COLOR[brush === "smooth" ? "smooth" : sign() > 0 ? "add" : "carve"];
  (cursor.material as THREE.MeshBasicMaterial).color.set(color);
  (mirrorCursor.material as THREE.MeshBasicMaterial).color.set(color);
  // Raw value a little below the surface, in units of ISO (surface = 1).
  const d = ray.direction;
  const inside = field.get(Math.round(hit.x + d.x * 2), Math.round(hit.y + d.y * 2), Math.round(hit.z + d.z * 2));
  hoverValue = inside / ISO;
}

// ---------------------------------------------------------------- pointer input
//
// One finger or the left button: on the surface it sculpts, in empty space
// it orbits. Right button orbits, middle button pans, the wheel zooms.
// Two fingers pinch to zoom and drag to pan.

type Gesture = "sculpt" | "orbit" | "pan" | "pinch" | "idle";
const pointers = new Map<number, { x: number; y: number }>();
let gesture: Gesture = "idle";
let pinchStart = { distance: 0, x: 0, y: 0 };

function pinchState(): { distance: number; x: number; y: number } {
  const [a, b] = [...pointers.values()];
  return { distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

canvas.addEventListener("pointerdown", (e) => {
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {
    // Not an active pointer (e.g. a synthetic event); capture is optional.
  }
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {
    if (stroke !== null) {
      if (performance.now() - stroke.startedAt < PINCH_GRACE_MS) cancelStroke(); else endStroke();
    }
    gesture = "pinch";
    pinchStart = pinchState();
    hideCursor();
    return;
  }
  if (pointers.size > 2) return;
  if (e.button === 1) { gesture = "pan"; return; }
  if (e.button === 2) { gesture = "orbit"; return; }
  const ray = rayAt(e.clientX, e.clientY);
  const hit = pickWith(liveSampler(), ray);
  if (hit === null) { gesture = "orbit"; return; }
  gesture = "sculpt";
  startStroke(e.pointerId, hit);
  updateCursor(hit, ray);
});

canvas.addEventListener("pointermove", (e) => {
  const prev = pointers.get(e.pointerId);
  if (prev === undefined) {
    // Hover (mouse with no button down): show the brush.
    if (e.pointerType === "mouse") {
      const ray = rayAt(e.clientX, e.clientY);
      updateCursor(pickWith(liveSampler(), ray), ray);
    }
    return;
  }
  const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (gesture === "sculpt" && stroke !== null && e.pointerId === stroke.pointerId) {
    const ray = rayAt(e.clientX, e.clientY);
    const hit = pickWith(strokeSampler(), ray);
    if (hit !== null) addStamps(stroke, new THREE.Vector3(hit.x, hit.y, hit.z));
    updateCursor(hit, ray);
  } else if (gesture === "orbit") {
    orbit(dx, dy);
  } else if (gesture === "pan") {
    pan(dx, dy);
  } else if (gesture === "pinch" && pointers.size === 2) {
    const now = pinchState();
    if (now.distance > 0 && pinchStart.distance > 0) zoom(pinchStart.distance / now.distance);
    pan(now.x - pinchStart.x, now.y - pinchStart.y);
    pinchStart = now;
  }
});

function release(e: PointerEvent): void {
  if (!pointers.delete(e.pointerId)) return;
  if (stroke !== null && e.pointerId === stroke.pointerId) endStroke();
  // Lifting one finger of a pinch should not turn into an orbit jump.
  gesture = pointers.size === 0 ? "idle" : gesture === "pinch" ? "idle" : gesture;
  if (e.pointerType !== "mouse") hideCursor();
}
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
canvas.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse" && stroke === null) hideCursor(); });
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  zoom(Math.exp(e.deltaY * 0.001));
}, { passive: false });

// ---------------------------------------------------------------- UI

const modeNotes: Record<SyncMode, string> = {
  A: "届く順番を問わず一致する。盛った回数ぶん内部に値が溜まり、削りにくくなる。",
  B: "値を 0〜2×ISO に制限。削りやすく、なめらかも使える。同時編集では全員がサーバーの順で適用し、割り込まれたら自分の未確定分を巻き戻す。",
};

function setPressed(on: HTMLElement, off: HTMLElement): void {
  on.setAttribute("aria-pressed", "true");
  off.setAttribute("aria-pressed", "false");
}

function setMode(m: SyncMode): void {
  mode = m;
  if (m === "A") setPressed($("modeA"), $("modeB")); else setPressed($("modeB"), $("modeA"));
  $("modeNote").textContent = modeNotes[m];
  // Smoothing reads current values, so mode A replicas would disagree.
  $<HTMLButtonElement>("smooth").disabled = m === "A";
  if (m === "A" && brush === "smooth") setBrush("add");
  reset();
}

function setBrush(b: Brush): void {
  if (b === "smooth" && mode === "A") return;
  brush = b;
  for (const id of ["add", "carve", "smooth"] as const) $(id).setAttribute("aria-pressed", String(id === b));
}

function setMirror(on: boolean): void {
  mirror = on;
  $("mirror").setAttribute("aria-pressed", String(on));
  if (!on) mirrorCursor.visible = false;
}

let benchRunning = false;
/** Plain-text result of the last bench run, for the copy button. */
let benchReport = "";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API blocked (e.g. inside a sandboxed frame): copy via a selection.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    area.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

async function copyBench(): Promise<void> {
  const button = $<HTMLButtonElement>("benchCopy");
  const ok = await copyText(benchReport);
  button.textContent = ok ? "コピーしました" : "コピーできませんでした（結果を長押しで選択）";
  setTimeout(() => { button.textContent = "結果をコピー"; }, 2000);
}

/** Measures mode B rollback on this device; one case per task so the page stays responsive. */
async function runBench(): Promise<void> {
  if (benchRunning) return;
  benchRunning = true;
  const out = $("benchOut");
  const button = $<HTMLButtonElement>("bench");
  button.disabled = true;
  $("benchCopy").hidden = true;
  const rows: BenchResult[] = [];
  const yieldToPage = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
  try {
    out.textContent = "準備中…";
    await yieldToPage();
    benchRollback(BENCH_CASES[0], 2); // warm up the JIT
    for (const [i, c] of BENCH_CASES.entries()) {
      out.textContent = `${formatBench(rows)}\n計測中 ${i + 1}/${BENCH_CASES.length}…`;
      await yieldToPage();
      rows.push(benchRollback(c, 3));
    }
    benchReport = `${formatBench(rows)}\n\n端末: ${navigator.userAgent}\n計測: ${new Date().toISOString()}`;
    $("benchCopy").hidden = false;
    out.textContent = `${formatBench(rows)}\n\n巻き戻し＝未確定の自分の操作を戻し、他人の操作を挟んで適用し直す 1 回分。未確定 6／18 は往復 100／300 ms 相当（1 フレーム 1 操作、1 操作 3 スタンプ）。`;
  } catch (e) {
    out.textContent = `計測に失敗: ${String(e)}`;
  } finally {
    button.disabled = false;
    benchRunning = false;
  }
}

function setRadius(r: number): void {
  radius = Math.max(2, Math.min(32, r));
  $<HTMLInputElement>("radius").value = String(radius);
  $("radiusOut").textContent = String(radius);
  cursor.scale.setScalar(radius);
}

function setStrength(s: number): void {
  strength = s;
  $("strengthOut").textContent = String(s);
}

$("modeA").addEventListener("click", () => setMode("A"));
$("modeB").addEventListener("click", () => setMode("B"));
$("add").addEventListener("click", () => setBrush("add"));
$("carve").addEventListener("click", () => setBrush("carve"));
$("smooth").addEventListener("click", () => setBrush("smooth"));
$("mirror").addEventListener("click", () => setMirror(!mirror));
$("bench").addEventListener("click", () => void runBench());
$("benchCopy").addEventListener("click", () => void copyBench());
$("perf").addEventListener("click", () => void startPerf());
$("perfCopy").addEventListener("click", () => void copyPerf());
$("size128").addEventListener("click", () => setCanvas(64));
$("size256").addEventListener("click", () => setCanvas(128));
$("undo").addEventListener("click", undo);
$("reset").addEventListener("click", reset);
$<HTMLInputElement>("radius").addEventListener("input", (e) => setRadius(Number((e.target as HTMLInputElement).value)));
$<HTMLInputElement>("strength").addEventListener("input", (e) => setStrength(Number((e.target as HTMLInputElement).value)));

window.addEventListener("keydown", (e) => {
  if (e.key === "Alt") { altHeld = true; e.preventDefault(); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
  if (e.key === "[") setRadius(radius - 1);
  if (e.key === "]") setRadius(radius + 1);
});
window.addEventListener("keyup", (e) => { if (e.key === "Alt") altHeld = false; });
window.addEventListener("blur", () => { altHeld = false; });

function reportStats(now: number): void {
  const elapsed = now - stats.lastReport;
  if (elapsed < 500) return;
  let tris = 0;
  for (const m of meshes.values()) tris += (m.geometry.index?.count ?? 0) / 3;
  $("stats").textContent = [
    `fps            ${((stats.frames * 1000) / elapsed).toFixed(0)}`,
    `適用 最大      ${stats.maxApplyMs.toFixed(1)} ms`,
    `メッシュ 最大  ${stats.maxMeshMs.toFixed(1)} ms`,
    `三角形         ${tris.toLocaleString()}`,
    `確保ブリック   ${field.bricks.size}`,
    `操作数         ${stats.opsApplied}`,
    `戻す履歴       ${history.length} 件 / ${(history.bytes / 1048576).toFixed(1)} MB`,
    `カーソル下の値 ${hoverValue === null ? "-" : `${hoverValue.toFixed(2)}（表面=1）`}`,
  ].join("\n");
  stats.frames = 0;
  stats.maxApplyMs = 0;
  stats.maxMeshMs = 0;
  stats.lastReport = now;
}

let perfDriver: ((now: number) => void) | null = null;
let perfSamples: FrameSample[] | null = null;
let lastFrameAt = 0;

function frame(now: number): void {
  const t0 = performance.now();
  frameCost.apply = 0;
  frameCost.mesh = 0;
  perfDriver?.(now);
  flushStroke();
  remesh();
  placeCamera();
  renderer.render(scene, camera);
  perfSamples?.push({ interval: now - lastFrameAt, work: performance.now() - t0, apply: frameCost.apply, mesh: frameCost.mesh });
  lastFrameAt = now;
  stats.frames++;
  reportStats(now);
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- performance run

const nextFrame = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));
const triangleCount = (): number => {
  let t = 0;
  for (const m of meshes.values()) t += (m.geometry.index?.count ?? 0) / 3;
  return t;
};

interface PerfScene {
  name: string; // padded to 16 columns (kana count as two)
  brush: Brush | null; // null: no stroke, the camera orbits
  radius: number;
}

const PERF_SCENES: PerfScene[] = [
  { name: "回転のみ        ", brush: null, radius: 8 },
  { name: "盛る 半径8      ", brush: "add", radius: 8 },
  { name: "なめらか 半径8  ", brush: "smooth", radius: 8 },
  { name: "盛る 半径16     ", brush: "add", radius: 16 },
  { name: "なめらか 半径16 ", brush: "smooth", radius: 16 },
  { name: "盛る 半径32     ", brush: "add", radius: 32 },
];

/** Stroke speed in voxels per second, the same on both canvases. */
const PERF_SPEED = 120;

/**
 * Runs each scene on 128^3 and 256^3 in mode B and records every frame.
 * Strokes sweep back and forth across the front of the ball at a fixed
 * speed, picking the surface each frame like a finger would.
 */
async function runPerf(seconds: number): Promise<{ rows: PerfRow[]; firstMesh: Array<{ edge: number; ms: number; triangles: number }> }> {
  const saved = { mode, canvasHalf, brush, radius, mirror, view: { ...view, target: view.target.clone() } };
  const rows: PerfRow[] = [];
  const firstMesh: Array<{ edge: number; ms: number; triangles: number }> = [];
  setMirror(false);
  if (mode !== "B") setMode("B");
  try {
    for (const half of [64, 128] as const) {
      const edge = half * 2;
      setCanvas(half);
      const t0 = performance.now();
      remesh();
      firstMesh.push({ edge, ms: performance.now() - t0, triangles: triangleCount() });
      for (const sc of PERF_SCENES) {
        reset();
        remesh();
        setRadius(sc.radius);
        if (sc.brush !== null) setBrush(sc.brush);
        view.theta = 0;
        view.phi = Math.PI / 2;
        const surface = half * 0.44;
        await nextFrame();
        await nextFrame();
        const start = performance.now();
        perfSamples = [];
        perfDriver = (now) => {
          const t = (now - start) / 1000;
          if (sc.brush === null) {
            view.theta = t * 0.8;
            return;
          }
          // Back and forth over +-50 degrees of the front, constant speed.
          const span = (100 * Math.PI) / 180;
          const s = ((PERF_SPEED * t) / surface) % (2 * span);
          const a = (s < span ? s : 2 * span - s) - span / 2;
          const dir = new THREE.Vector3(Math.sin(a), 0.15, Math.cos(a)).normalize();
          const ray = new THREE.Ray(dir.clone().multiplyScalar(half * 1.5), dir.clone().negate());
          const hit = pickWith(stroke === null ? liveSampler() : strokeSampler(), ray);
          if (hit === null) return;
          if (stroke === null) startStroke(-1, hit);
          else addStamps(stroke, new THREE.Vector3(hit.x, hit.y, hit.z));
        };
        while (performance.now() - start < seconds * 1000) await nextFrame();
        perfDriver = null;
        endStroke();
        const samples = perfSamples;
        perfSamples = null;
        rows.push(summarize(edge, sc.name, samples, triangleCount(), field.bricks.size));
      }
    }
  } finally {
    perfDriver = null;
    perfSamples = null;
    if (saved.canvasHalf !== canvasHalf) setCanvas(saved.canvasHalf);
    if (saved.mode !== mode) setMode(saved.mode);
    else reset();
    setBrush(saved.brush);
    setRadius(saved.radius);
    setMirror(saved.mirror);
    Object.assign(view, saved.view);
  }
  return { rows, firstMesh };
}

let perfRunning = false;
let perfReport = "";

async function startPerf(): Promise<void> {
  if (perfRunning || benchRunning) return;
  perfRunning = true;
  const out = $("perfOut");
  const button = $<HTMLButtonElement>("perf");
  button.disabled = true;
  $("perfCopy").hidden = true;
  out.textContent = "計測中…（約 40 秒。触らずに待ってください）";
  try {
    const { rows, firstMesh } = await runPerf(3);
    const table = formatPerf(rows, firstMesh);
    perfReport = `${table}\n\n画面: ${window.innerWidth}×${window.innerHeight} CSS px、devicePixelRatio ${window.devicePixelRatio}（描画は最大 2 倍）\n端末: ${navigator.userAgent}\n計測: ${new Date().toISOString()}`;
    out.textContent = `${table}\n\n方式 B。場面ごとに 3 秒。処理＝1 フレーム内の適用・メッシュ化・描画命令の合計（GPU の描画時間は fps に表れる）。ストロークは毎秒 ${PERF_SPEED} ボクセルで往復。`;
    $("perfCopy").hidden = false;
  } catch (e) {
    out.textContent = `計測に失敗: ${String(e)}`;
  } finally {
    button.disabled = false;
    perfRunning = false;
  }
}

async function copyPerf(): Promise<void> {
  const button = $<HTMLButtonElement>("perfCopy");
  const ok = await copyText(perfReport);
  button.textContent = ok ? "コピーしました" : "コピーできませんでした（結果を長押しで選択）";
  setTimeout(() => { button.textContent = "結果をコピー"; }, 2000);
}

// Hook for automated checks (scripts/app-check.ts).
Object.assign(window, {
  __oekaki: {
    meshCount: () => meshes.size,
    opsApplied: () => stats.opsApplied,
    historyLength: () => history.length,
    historyBytes: () => history.bytes,
    valueAt: (x: number, y: number, z: number) => field.get(x, y, z),
    hash: () => field.hash(),
    setMode,
    /** Whether the field is mirror-symmetric across x = 0 within the canvas. */
    symmetric: () => {
      for (let z = -canvasHalf; z < canvasHalf; z++)
        for (let y = -canvasHalf; y < canvasHalf; y++)
          for (let x = 1; x < canvasHalf; x++) if (field.get(x, y, z) !== field.get(-x, y, z)) return false;
      return true;
    },
    setBrush,
    setMirror,
    setCanvas,
    triangles: triangleCount,
    /** Short performance run for automated checks. */
    runPerf: (seconds: number) => runPerf(seconds).then((r) => formatPerf(r.rows, r.firstMesh)),
  },
});

// The details panel starts open where there is room for it.
if (window.matchMedia("(min-width: 721px)").matches) $<HTMLDetailsElement>("more").open = true;

setBrush("add");
setMirror(false);
setRadius(radius);
setStrength(strength);
setMode("A");
placeCamera();
requestAnimationFrame(frame);
