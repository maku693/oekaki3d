// Smoke test for the sculpting app in headless Chromium: it loads, meshes
// the seed sphere, a drag sculpts, undo reverts, and both modes work.
// Usage: node scripts/app-check.ts [screenshot-dir]
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer } from "./serve.ts";

interface Page {
  goto(url: string): Promise<unknown>;
  waitForFunction(fn: string, arg?: unknown, opts?: { timeout: number }): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  screenshot(opts: { path: string }): Promise<unknown>;
  on(event: "console" | "pageerror", fn: (m: { type?: () => string; text?: () => string; message?: string }) => void): void;
  mouse: {
    move(x: number, y: number, opts?: { steps: number }): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
  };
}

const require = createRequire(import.meta.url);
const { chromium } = require("playwright") as {
  chromium: { launch(): Promise<{ newPage(o: object): Promise<Page>; close(): Promise<void> }> };
};

const outDir = process.argv[2];
const { server, url } = await startServer();
const browser = await chromium.launch();
const errors: string[] = [];
let failed = false;
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed = true;
};

try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  page.on("pageerror", (e) => errors.push(e.message ?? String(e)));
  page.on("console", (m) => { if (m.type?.() === "error") errors.push(m.text?.() ?? ""); });
  await page.goto(url);
  await page.waitForFunction("window.__oekaki && window.__oekaki.meshCount() > 0", undefined, { timeout: 30_000 });
  const shot = async (name: string): Promise<void> => {
    if (outDir) await page.screenshot({ path: join(outDir, `${name}.png`) });
  };
  const state = (): Promise<{ ops: number; history: number; hash: string; meshes: number }> =>
    page.evaluate("({ ops: __oekaki.opsApplied(), history: __oekaki.historyLength(), hash: __oekaki.hash(), meshes: __oekaki.meshCount() })");
  const frames = (n: number): Promise<unknown> =>
    page.evaluate(`new Promise(r => { let i = 0; const f = () => ++i >= ${n} ? r() : requestAnimationFrame(f); requestAnimationFrame(f); })`);

  for (const mode of ["A", "B"]) {
    await page.evaluate(`__oekaki.setMode("${mode}")`);
    await frames(3);
    const before = await state();
    check(before.meshes > 0, `${mode}: seed sphere meshed (${before.meshes} bricks)`);
    await shot(`${mode}-0-seed`);

    // Drag across the front of the sphere (screen centre is the sphere).
    await page.mouse.move(520, 360);
    await page.mouse.down();
    await page.mouse.move(600, 330, { steps: 12 });
    await frames(2);
    await page.mouse.up();
    await frames(3);
    const after = await state();
    check(after.ops > before.ops, `${mode}: stroke applied ops (${after.ops - before.ops})`);
    check(after.history === 1, `${mode}: stroke recorded in history`);
    check(after.hash !== before.hash, `${mode}: stroke changed the field`);
    await shot(`${mode}-1-stroke`);
    if (outDir) await page.screenshot({ path: join(outDir, `${mode}-1-stroke-zoom.png`), clip: { x: 430, y: 220, width: 300, height: 220 } } as never);

    await page.evaluate("document.getElementById('undo').click()");
    await frames(3);
    const undone = await state();
    check(undone.history === 0, `${mode}: undo pops history`);
    check(undone.hash === before.hash, `${mode}: undo restores the field exactly`);

    // Carve with a strong brush (the reported case for mode B), then undo.
    await page.evaluate("document.getElementById('carve').click(); const s = document.getElementById('strength'); s.value = '1024'; s.dispatchEvent(new Event('input'))");
    await page.mouse.move(520, 360);
    await page.mouse.down();
    await page.mouse.move(600, 330, { steps: 12 });
    await frames(2);
    await page.mouse.up();
    await frames(3);
    const carved = await state();
    check(carved.hash !== undone.hash, `${mode}: carve changed the field`);
    await page.evaluate("document.getElementById('undo').click()");
    await frames(3);
    check((await state()).hash === undone.hash, `${mode}: undo after a strong carve restores the field exactly`);
    await page.evaluate("document.getElementById('add').click(); const s = document.getElementById('strength'); s.value = '384'; s.dispatchEvent(new Event('input'))");

    const drag = async (): Promise<void> => {
      await page.mouse.move(520, 360);
      await page.mouse.down();
      await page.mouse.move(600, 330, { steps: 12 });
      await frames(2);
      await page.mouse.up();
      await frames(3);
    };
    // Smoothing: mode B only (it reads current values).
    const smoothDisabled = await page.evaluate<boolean>("document.getElementById('smooth').disabled");
    check(smoothDisabled === (mode === "A"), `${mode}: smooth button ${mode === "A" ? "disabled" : "enabled"}`);
    if (mode === "B") {
      await page.evaluate("__oekaki.setBrush('carve')");
      await drag(); // something rough to smooth
      const rough = await state();
      await page.evaluate("__oekaki.setBrush('smooth')");
      await drag();
      const smoothed = await state();
      check(smoothed.hash !== rough.hash && smoothed.history === rough.history + 1, "B: smoothing stroke changed the field");
      await shot("B-2-smooth");
      await page.evaluate("document.getElementById('undo').click()");
      await frames(3);
      check((await state()).hash === rough.hash, "B: undo after smoothing restores the field exactly");
      await page.evaluate("document.getElementById('undo').click(); __oekaki.setBrush('add')");
      await frames(3);
    }
    // Mirror: a stroke off the centre line keeps the symmetric seed symmetric.
    check(await page.evaluate<boolean>("__oekaki.symmetric()"), `${mode}: seed is symmetric`);
    await page.evaluate("__oekaki.setMirror(true)");
    await drag();
    const mirrored = await state();
    check(mirrored.hash !== undone.hash && await page.evaluate<boolean>("__oekaki.symmetric()"), `${mode}: mirrored stroke keeps the field symmetric`);
    await shot(`${mode}-3-mirror`);
    await page.evaluate("document.getElementById('undo').click(); __oekaki.setMirror(false)");
    await frames(3);
    await drag();
    check(!(await page.evaluate<boolean>("__oekaki.symmetric()")), `${mode}: the same stroke without mirror breaks symmetry (the check can fail)`);
    await page.evaluate("document.getElementById('undo').click()");
    await frames(3);
  }

  // 256^3 canvas: the seed ball is twice as wide, so about 4x the triangles.
  await page.evaluate("__oekaki.setMode('B'); __oekaki.setCanvas(64)");
  await frames(3);
  const tri128 = await page.evaluate<number>("__oekaki.triangles()");
  await page.evaluate("__oekaki.setCanvas(128)");
  await frames(3);
  const tri256 = await page.evaluate<number>("__oekaki.triangles()");
  check(tri256 > 3.5 * tri128 && tri256 < 4.5 * tri128, `256^3: seed has about 4x the triangles of 128^3 (${tri128} -> ${tri256})`);
  await shot("canvas-256");
  await page.mouse.move(520, 360);
  await page.mouse.down();
  await page.mouse.move(600, 330, { steps: 12 });
  await frames(2);
  await page.mouse.up();
  await frames(3);
  check((await state()).history === 1, "256^3: a drag sculpts");
  await page.evaluate("__oekaki.setCanvas(64)");
  await frames(3);

  // Short performance run: every scene reports on both canvases and the
  // previous state comes back.
  const perf = await page.evaluate<string>("__oekaki.runPerf(0.4)");
  const perfRows = perf.split("\n").filter((l) => /^\s*(128|256)\s/.test(l));
  check(perfRows.length === 12 && /128³ 最初/.test(perf) && /256³ 最初/.test(perf), `perf: 6 scenes x 2 canvases reported (${perfRows.length})`);
  check(perfRows.every((l) => Number(l.trim().split(/\s+/)[3]) > 0 || Number(l.trim().split(/\s+/)[4]) > 0), "perf: every scene measured frames");
  console.log(perf);
  await frames(3);
  check(await page.evaluate<number>("__oekaki.triangles()") === tri128, "perf: canvas and model restored afterwards");

  // The on-device rollback benchmark runs to completion.
  await page.evaluate("document.getElementById('more').open = true; document.getElementById('bench').click()");
  await page.waitForFunction("document.getElementById('benchOut').textContent.includes('巻き戻し＝')", undefined, { timeout: 180_000 });
  const benchText = await page.evaluate<string>("document.getElementById('benchOut').textContent");
  const table = benchText.split("\n\n")[0];
  check(table.split("\n").filter((l) => /ms/.test(l)).length === 12, "bench: all 12 cases reported");
  console.log(table);
  await shot("bench");
  check(await page.evaluate<boolean>("!document.getElementById('benchCopy').hidden"), "bench: copy button shown after the run");
  await page.evaluate("document.getElementById('benchCopy').click()");
  await page.waitForFunction("document.getElementById('benchCopy').textContent !== '結果をコピー'", undefined, { timeout: 5_000 });
  const copyLabel = await page.evaluate<string>("document.getElementById('benchCopy').textContent");
  check(copyLabel === "コピーしました", `bench: copy reports success (${copyLabel})`);
  // With details open and results shown, the desktop panel is taller than
  // the window, so it must scroll rather than run off screen.
  const scroll = await page.evaluate<{ fits: boolean; overflows: boolean; scrolled: number }>(`(() => {
    const p = document.getElementById("panel");
    const r = p.getBoundingClientRect();
    p.scrollTop = 10000;
    return { fits: r.bottom <= window.innerHeight, overflows: p.scrollHeight > p.clientHeight, scrolled: p.scrollTop };
  })()`);
  check(scroll.fits && scroll.overflows && scroll.scrolled > 0, `desktop: panel stays on screen and scrolls (${JSON.stringify(scroll)})`);
  // Phone-sized viewport with touch. Synthetic pointer events stand in for
  // fingers, since Playwright has no multi-touch API.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  phone.on("pageerror", (e) => errors.push(e.message ?? String(e)));
  await phone.goto(url);
  await phone.waitForFunction("window.__oekaki && window.__oekaki.meshCount() > 0", undefined, { timeout: 30_000 });
  const phoneFrames = (n: number): Promise<unknown> =>
    phone.evaluate(`new Promise(r => { let i = 0; const f = () => ++i >= ${n} ? r() : requestAnimationFrame(f); requestAnimationFrame(f); })`);
  const finger = (type: string, id: number, x: number, y: number): Promise<unknown> =>
    phone.evaluate(`document.getElementById("view").dispatchEvent(new PointerEvent("${type}", { pointerId: ${id}, pointerType: "touch", isPrimary: ${id === 1}, button: 0, clientX: ${x}, clientY: ${y}, bubbles: true }))`);
  const phoneState = (): Promise<{ history: number; hash: string }> =>
    phone.evaluate("({ history: __oekaki.historyLength(), hash: __oekaki.hash() })");
  await phoneFrames(3);
  if (outDir) await phone.screenshot({ path: join(outDir, "phone-0.png") });

  const p0 = await phoneState();
  await finger("pointerdown", 1, 170, 400);
  for (let i = 1; i <= 8; i++) { await finger("pointermove", 1, 170 + i * 6, 400 - i * 2); await phoneFrames(1); }
  await finger("pointerup", 1, 218, 384);
  await phoneFrames(3);
  const p1 = await phoneState();
  check(p1.history === 1 && p1.hash !== p0.hash, "phone: one-finger stroke on the surface sculpts");
  if (outDir) await phone.screenshot({ path: join(outDir, "phone-1-stroke.png") });

  // Run the pinch inside the page so the second finger lands one frame
  // after the first, as it would on a real phone.
  const pinch = await phone.evaluate<{ changedBeforePinch: boolean }>(`(async () => {
    const view = document.getElementById("view");
    const ev = (type, id, x, y) => view.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: "touch", isPrimary: id === 1, button: 0, clientX: x, clientY: y, bubbles: true }));
    const frame = () => new Promise(r => requestAnimationFrame(r));
    const before = __oekaki.hash();
    ev("pointerdown", 1, 190, 420);
    ev("pointermove", 1, 196, 417);
    await frame();
    const changedBeforePinch = __oekaki.hash() !== before;
    ev("pointerdown", 2, 240, 360);
    ev("pointermove", 2, 260, 380);
    ev("pointerup", 1, 196, 417);
    ev("pointerup", 2, 260, 380);
    return { changedBeforePinch };
  })()`);
  await phoneFrames(3);
  const p2 = await phoneState();
  check(pinch.changedBeforePinch, "phone: the first finger had already sculpted before the pinch began");
  check(p2.history === 1 && p2.hash === p1.hash, `phone: a touch that becomes a pinch is taken back exactly (${JSON.stringify({ p1, p2 })})`);

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
