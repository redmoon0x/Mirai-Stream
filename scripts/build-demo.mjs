import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');
const demoDir = join(root, 'demo');
const outDir = join(root, 'docs', 'demo');

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await cp(srcDir, outDir, { recursive: true });
await cp(join(demoDir, 'demo-shim.js'), join(outDir, 'demo-shim.js'));

const indexPath = join(outDir, 'index.html');
let html = await readFile(indexPath, 'utf8');

const shimTag = '<script src="demo-shim.js"></script>\n  <script src="main.js"></script>';
if (!html.includes('<script src="main.js"></script>')) {
  throw new Error('Could not find main.js script tag in src/index.html');
}
html = html.replace('<script src="main.js"></script>', shimTag);

const badge = `
  <a href="https://github.com/redmoon0x/Mirai-Stream" target="_blank" rel="noopener"
     style="position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:999px;background:rgba(15,23,42,.88);color:#e2e8f0;border:1px solid rgba(148,163,184,.35);text-decoration:none;font:600 12px/1 Inter,Segoe UI,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);backdrop-filter:blur(8px);">
    <span style="width:8px;height:8px;border-radius:50%;background:#34d399;display:inline-block;"></span>
    Interactive demo · sample library · get the desktop app
  </a>
`;
html = html.replace('</body>', `${badge}</body>`);
await writeFile(indexPath, html, 'utf8');
await writeFile(join(root, 'docs', '.nojekyll'), '');

console.log('Built GitHub Pages demo in docs/demo');
