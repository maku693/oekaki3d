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
    if (mode === "A") check(undone.hash === before.hash, "A: undo restores the field exactly");
    else console.log(`info B: undo ${undone.hash === before.hash ? "restored the field exactly" : "did not restore the field exactly (expected where values hit the clamp)"}`);
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
