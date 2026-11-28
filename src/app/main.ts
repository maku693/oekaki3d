import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { opBounds } from "../core/brush.ts";
import { BRICK_SHIFT, SUB } from "../core/constants.ts";
import { brickKey, Field } from "../core/field.ts";
import { inverseOf, parseOp, type Op, type Sign } from "../core/op.ts";
import { brickSampler, fieldOptionsFor, ISO, type Sampler, type SyncMode } from "../sculpt/display.ts";
import { affectedBricks, meshBrick } from "../sculpt/mesher.ts";
import { pick, type Hit } from "../sculpt/pick.ts";

// The sculptable canvas is a fixed cube of voxels [-64, 64) for M1.
const CANVAS_HALF = 64;
const PICK_MIN = -CANVAS_HALF;
const PICK_MAX = CANVAS_HALF - 1;
const SEED_RADIUS = 40; // voxels; the surface ends up at about 0.71x this

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ---------------------------------------------------------------- three.js

const canvas = $<HTMLCanvasElement>("view");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x202226);
const camera = new THREE.PerspectiveCamera(40, 1, 0.5, 2000);
camera.position.set(0, 40, 150);
scene.add(camera);
scene.add(new THREE.HemisphereLight(0xffffff, 0x404048, 1.2));
const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
keyLight.position.set(60, 80, 100);
camera.add(keyLight);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };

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

function resize(): void {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  camera.aspect = window.innerWidth / window.innerHeight;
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

/** Undo history: one entry per stroke, each a list of ops. */
const history: Op[][] = [];

interface Stroke {
  pointerId: number;
  ops: Op[];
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

const stats = { opsApplied: 0, applyMs: 0, meshMs: 0, frames: 0, lastReport: performance.now(), fps: 0, maxApplyMs: 0, maxMeshMs: 0 };

const sign = (): Sign => (altHeld ? (-baseSign as Sign) : baseSign);

// ---------------------------------------------------------------- field edits

function applyOp(op: Op): void {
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
  field.applyOp(op);
  const dt = performance.now() - t0;
  stats.applyMs += dt;
  stats.maxApplyMs = Math.max(stats.maxApplyMs, dt);
  stats.opsApplied++;
  const a = affectedBricks(b);
  for (let z = a.bz0; z <= a.bz1; z++)
    for (let y = a.by0; y <= a.by1; y++)
      for (let x = a.bx0; x <= a.bx1; x++) dirty.set(brickKey(x, y, z), [x, y, z]);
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
  const dt = performance.now() - t0;
  stats.meshMs += dt;
  stats.maxMeshMs = Math.max(stats.maxMeshMs, dt);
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
  const ops = history.pop();
  if (ops === undefined) return;
  for (let i = ops.length - 1; i >= 0; i--) applyOp(inverseOf(ops[i], `${ops[i].id}~undo`));
}

// ---------------------------------------------------------------- picking and strokes

const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();

function rayFor(e: PointerEvent): THREE.Ray {
  const r = canvas.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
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
  applyOp(op);
}

function endStroke(): void {
  if (stroke === null) return;
  flushStroke();
  if (stroke.ops.length > 0) history.push(stroke.ops);
  stroke = null;
  strokeBase.clear();
  controls.enabled = true;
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

// Capture phase on window runs before OrbitControls' own listener on the
// canvas: a press on the surface sculpts, a press in empty space orbits.
window.addEventListener("pointerdown", (e) => {
  if (e.target !== canvas || e.button !== 0 || stroke !== null) return;
  const hit = pickWith(liveSampler(), rayFor(e));
  if (hit === null) return;
  controls.enabled = false;
  canvas.setPointerCapture(e.pointerId);
  stroke = { pointerId: e.pointerId, ops: [], pending: [], last: null };
  addStamps(stroke, new THREE.Vector3(hit.x, hit.y, hit.z));
}, { capture: true });

canvas.addEventListener("pointermove", (e) => {
  const ray = rayFor(e);
  if (stroke !== null && e.pointerId === stroke.pointerId) {
    const hit = pickWith(strokeSampler(), ray);
    if (hit !== null) addStamps(stroke, new THREE.Vector3(hit.x, hit.y, hit.z));
    updateCursor(hit, ray);
  } else if (stroke === null) {
    updateCursor(pickWith(liveSampler(), ray), ray);
  }
});

const finish = (e: PointerEvent): void => {
  if (stroke !== null && e.pointerId === stroke.pointerId) endStroke();
};
canvas.addEventListener("pointerup", finish);
canvas.addEventListener("pointercancel", finish);
canvas.addEventListener("pointerleave", () => { if (stroke === null) cursor.visible = false; });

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
  $("radiusOut").textContent = `${radius} ボクセル`;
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
  stats.fps = (stats.frames * 1000) / elapsed;
  let tris = 0;
  for (const m of meshes.values()) tris += (m.geometry.index?.count ?? 0) / 3;
  $("stats").textContent = [
    `fps            ${stats.fps.toFixed(0)}`,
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
  controls.update();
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

setSign(1);
setRadius(radius);
setStrength(strength);
setMode("A");
requestAnimationFrame(frame);
