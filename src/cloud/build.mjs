import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const dist = new URL('dist/', import.meta.url);
const index = new URL('../browser/index.html', import.meta.url);
await mkdir(dist, { recursive: true });
await build({
  entryPoints: [fileURLToPath(new URL('../browser/main.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('app.js', dist)), target: 'es2022',
  bundle: true, platform: 'browser', format: 'esm', minify: true,
});
const html = await readFile(index, 'utf8');
const marker = 'src="/modules/browser/main.ts"';
if (!html.includes(marker)) throw new Error('Browser entry tag changed; update the cloud build.');
await writeFile(new URL('index.html', dist), html.replace(marker, 'src="/app.js"'));
console.log(`V3 Cloudflare assets: ${fileURLToPath(dist)}`);
