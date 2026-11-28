// Runs the convergence suite in Node and in every Playwright browser that is
// installed, and checks that all of them produce bit-identical hashes.
import { createRequire } from "node:module";
import { runSuite } from "../src/sim/suite.ts";
import { startServer } from "./serve.ts";

interface BrowserType {
  name(): string;
  launch(): Promise<{
    newPage(): Promise<{
      goto(url: string): Promise<unknown>;
      waitForFunction(fn: string, arg?: unknown, opts?: { timeout: number }): Promise<unknown>;
      evaluate<T>(fn: string): Promise<T>;
    }>;
    close(): Promise<void>;
  }>;
}

const require = createRequire(import.meta.url);
const playwright = require("playwright") as Record<"chromium" | "firefox" | "webkit", BrowserType>;

const expected = JSON.stringify(runSuite());
console.log(`node     ${expected}`);

const { server, url } = await startServer();
let failures = 0;
let ran = 0;
try {
  for (const type of [playwright.chromium, playwright.firefox, playwright.webkit]) {
    let browser;
    try {
      browser = await type.launch();
    } catch (e) {
      const reason = (e instanceof Error ? e.message : String(e)).split("\n")[0];
      console.log(`${type.name().padEnd(8)} SKIPPED (${reason})`);
      continue;
    }
    try {
      const page = await browser.newPage();
      await page.goto(`${url}browser/index.html`);
      await page.waitForFunction("window.__M0 !== undefined", undefined, { timeout: 120_000 });
      const out = await page.evaluate<{ ok: boolean; result?: unknown; error?: string }>("window.__M0");
      ran++;
      const got = out.ok ? JSON.stringify(out.result) : `ERROR ${out.error}`;
      const same = got === expected;
      if (!same) failures++;
      console.log(`${type.name().padEnd(8)} ${same ? "MATCH" : "MISMATCH"} ${same ? "" : got}`);
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
}

if (ran === 0) {
  console.error("no browser could be launched");
  process.exit(1);
}
process.exit(failures === 0 ? 0 : 1);
