// Minimal dev server: serves the repo, stripping TypeScript types on the fly
// so the browser runs exactly the same source as Node. No bundler.
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
};

export function startServer(port = 0): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const rel = path === "/" ? "browser/index.html" : normalize(path).replace(/^[/\\]+/, "");
    const file = join(ROOT, rel);
    const type = TYPES[extname(file)];
    if (!file.startsWith(ROOT + sep) || type === undefined) {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = await readFile(file, "utf8");
      if (file.endsWith(".ts")) body = stripTypeScriptTypes(body, { mode: "strip" });
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((ok) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const p = typeof addr === "object" && addr !== null ? addr.port : port;
      ok({ server, url: `http://127.0.0.1:${p}/` });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { url } = await startServer(Number(process.env.PORT ?? 5173));
  console.log(`serving ${ROOT} at ${url}`);
}
