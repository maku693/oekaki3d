import * as THREE from "three";
import { opBounds } from "../core/brush.ts";
import { BRICK, BRICK_SHIFT, SUB } from "../core/constants.ts";
import { brickCoords, brickKey, Field, type DeltaRecord } from "../core/field.ts";
import { inverseOf, parseOp, type Op, type Sign } from "../core/op.ts";
import { brickSampler, fieldOptionsFor, ISO, type Sampler, type SyncMode } from "../sculpt/display.ts";
import { affectedBricks, meshBrick } from "../sculpt/mesher.ts";
import { pick, type Hit } from "../sculpt/pick.ts";

// The sculptable canvas is a fixed cube of voxels [-64, 64) for M1.
const CANVAS_HALF = 64;
const PICK_MIN = -CANVAS_HALF;
const PICK_MAX = CANVAS_HALF - 1;
const SEED_RADIUS = 40; // voxels; the surface ends up at about 0.71x this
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

scene.add(new THREE.Box3Helper(
  new THREE.Box3(new THREE.Vector3(PICK_MIN, PICK_MIN, PICK_MIN), new THREE.Vector3(PICK_MAX, PICK_MAX, PICK_MAX)),
  0x3a3f47,
));

const clay = new THREE.MeshStandardMaterial({ color: 0xc8b6a2, roughness: 0.75, metalness: 0 });
const cursor = new THREE.Mesh(
  new THREE.SphereGeometry(1, 24, 16),
  new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, opacity: 0.35, depthTest: false }),
);
cursor.visible = false;
scene.add(cursor);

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
  view.distance = Math.max(30, Math.min(600, view.distance * factor));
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
let baseSign: Sign = 1;
let altHeld = false;
let radius = 8; // voxels
let strength = 384;
const clientId = Math.random().toString(36).slice(2, 8);
let opCounter = 0;

/**
 * Undo history, one entry per stroke. Mode A undoes with inverse ops, which
 * cancel exactly and sync like any other op. Mode B clamps on write, so an
 * inverse op can overshoot; there undo subtracts the change the stroke
 * actually made, recorded per voxel.
 */
interface HistoryEntry {
  ops: Op[];
  record: DeltaRecord | null;
}
const history: HistoryEntry[] = [];
const HISTORY_LIMIT = 100;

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

const sign = (): Sign => (altHeld ? (-baseSign as Sign) : baseSign);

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
  stats.maxApplyMs = Math.max(stats.maxApplyMs, performance.now() - t0);
  stats.opsApplied++;
  markDirty(b);
}

/** Takes back a stroke's effect (undo, or a cancelled pinch). */
function revert(entry: HistoryEntry, idSuffix: string): void {
  if (entry.record === null) {
    for (let i = entry.ops.length - 1; i >= 0; i--) applyOp(inverseOf(entry.ops[i], `${entry.ops[i].id}${idSuffix}`));
    return;
  }
  field.applyRecord(entry.record, -1);
  for (const key of entry.record.keys()) {
    const [bx, by, bz] = brickCoords(key);
    markDirty({ x0: bx * BRICK, y0: by * BRICK, z0: bz * BRICK, x1: bx * BRICK + BRICK - 1, y1: by * BRICK + BRICK - 1, z1: bz * BRICK + BRICK - 1 });
  }
}

function newOp(fields: { sign: Sign; strength: number; radius: number; stamps: number[] }): Op {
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
  stats.maxMeshMs = Math.max(stats.maxMeshMs, performance.now() - t0);
}

function reset(): void {
  stroke = null;
  strokeBase.clear();
  history.length = 0;
  for (const m of meshes.values()) {
    m.geometry.dispose();
    scene.remove(m);
  }
  meshes.clear();
  dirty.clear();
  field = new Field(fieldOptionsFor(mode));
  applyOp(newOp({ sign: 1, strength: 1024, radius: SEED_RADIUS * SUB, stamps: [0, 0, 0] }));
}

function undo(): void {
  if (stroke !== null) return;
  const entry = history.pop();
  if (entry !== undefined) revert(entry, "~undo");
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
  const op = newOp({ sign: sign(), strength, radius: radius * SUB, stamps: stroke.pending });
  stroke.pending = [];
  stroke.ops.push(op);
  applyOp(op, stroke.record ?? undefined);
}

function endStroke(): void {
  if (stroke === null) return;
  flushStroke();
  if (stroke.ops.length > 0) {
    history.push({ ops: stroke.ops, record: stroke.record });
    if (history.length > HISTORY_LIMIT) history.shift();
  }
  stroke = null;
  strokeBase.clear();
}

/** Takes back a stroke that was really the first finger of a pinch. */
function cancelStroke(): void {
  if (stroke === null) return;
  const entry = { ops: stroke.ops, record: stroke.record };
  stroke = null;
  strokeBase.clear();
  revert(entry, "~cancel");
}

let hoverValue: number | null = null;

function updateCursor(hit: Hit | null, ray: THREE.Ray): void {
  cursor.visible = hit !== null;
  hoverValue = null;
  if (hit === null) return;
  cursor.position.set(hit.x, hit.y, hit.z);
  cursor.scale.setScalar(radius);
  (cursor.material as THREE.MeshBasicMaterial).color.set(sign() > 0 ? 0x8ab4f8 : 0xf28b82);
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
    cursor.visible = false;
    return;
  }
  if (pointers.size > 2) return;
  if (e.button === 1) { gesture = "pan"; return; }
  if (e.button === 2) { gesture = "orbit"; return; }
  const ray = rayAt(e.clientX, e.clientY);
  const hit = pickWith(liveSampler(), ray);
  if (hit === null) { gesture = "orbit"; return; }
  gesture = "sculpt";
  stroke = { pointerId: e.pointerId, startedAt: performance.now(), ops: [], record: mode === "B" ? new Map() : null, pending: [], last: null };
  addStamps(stroke, new THREE.Vector3(hit.x, hit.y, hit.z));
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
  if (e.pointerType !== "mouse") cursor.visible = false;
}
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
canvas.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse" && stroke === null) cursor.visible = false; });
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  zoom(Math.exp(e.deltaY * 0.001));
}, { passive: false });

// ---------------------------------------------------------------- UI

const modeNotes: Record<SyncMode, string> = {
  A: "届く順番を問わず一致する。盛った回数ぶん内部に値が溜まり、削りにくくなる。",
  B: "値を 0〜2×ISO に制限。削りやすいが、同時編集では全員が同じ順で適用する必要がある。",
};

function setPressed(on: HTMLElement, off: HTMLElement): void {
  on.setAttribute("aria-pressed", "true");
  off.setAttribute("aria-pressed", "false");
}

function setMode(m: SyncMode): void {
  mode = m;
  if (m === "A") setPressed($("modeA"), $("modeB")); else setPressed($("modeB"), $("modeA"));
  $("modeNote").textContent = modeNotes[m];
  reset();
}

function setSign(s: Sign): void {
  baseSign = s;
  if (s > 0) setPressed($("add"), $("carve")); else setPressed($("carve"), $("add"));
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
$("add").addEventListener("click", () => setSign(1));
$("carve").addEventListener("click", () => setSign(-1));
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
    `カーソル下の値 ${hoverValue === null ? "-" : `${hoverValue.toFixed(2)}（表面=1）`}`,
  ].join("\n");
  stats.frames = 0;
  stats.maxApplyMs = 0;
  stats.maxMeshMs = 0;
  stats.lastReport = now;
}

function frame(now: number): void {
  flushStroke();
  remesh();
  placeCamera();
  renderer.render(scene, camera);
  stats.frames++;
  reportStats(now);
  requestAnimationFrame(frame);
}

// Hook for automated checks (scripts/app-check.ts).
Object.assign(window, {
  __oekaki: {
    meshCount: () => meshes.size,
    opsApplied: () => stats.opsApplied,
    historyLength: () => history.length,
    valueAt: (x: number, y: number, z: number) => field.get(x, y, z),
    hash: () => field.hash(),
    setMode,
  },
});

// The details panel starts open where there is room for it.
if (window.matchMedia("(min-width: 721px)").matches) $<HTMLDetailsElement>("more").open = true;

setSign(1);
setRadius(radius);
setStrength(strength);
setMode("A");
placeCamera();
requestAnimationFrame(frame);
