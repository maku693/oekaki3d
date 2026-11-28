// Builds dist/oekaki3d.html: one self-contained page of the sculpting app
// for publishing as a claude.ai Artifact. Our code is bundled inline;
// three.js loads from jsDelivr at the exact version in package-lock.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const threeVersion = JSON.parse(await readFile(`${root}node_modules/three/package.json`, "utf8")).version as string;

const result = await build({
  entryPoints: [`${root}src/app/main.ts`],
  bundle: true,
  format: "esm",
  external: ["three"],
  minify: true,
  target: "es2022",
  write: false,
});
const js = result.outputFiles[0].text.replaceAll("</script", "<\\/script");

const page = await readFile(`${root}app/index.html`, "utf8");
const pick = (re: RegExp): string => {
  const m = page.match(re);
  if (!m) throw new Error(`app/index.html: ${re} not found`);
  return m[1];
};
const title = pick(/(<title>[\s\S]*?<\/title>)/);
const style = pick(/(<style>[\s\S]*?<\/style>)/);
const body = pick(/<body>([\s\S]*?)<\/body>/).replace(/\s*<script type="module" src="[^"]*"><\/script>\s*/, "\n");

// The publish step wraps this in its own doctype/head/body skeleton.
const html = `${title}
${style}
<script type="importmap">${JSON.stringify({ imports: { three: `https://cdn.jsdelivr.net/npm/three@${threeVersion}/build/three.module.js` } })}</script>
${body.trim()}
<script type="module">${js}</script>
`;
await mkdir(`${root}dist`, { recursive: true });
await writeFile(`${root}dist/oekaki3d.html`, html);
console.log(`dist/oekaki3d.html  ${(html.length / 1024).toFixed(0)} KB  (three@${threeVersion} from jsDelivr)`);
