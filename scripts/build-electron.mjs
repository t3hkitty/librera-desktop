import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const outDir = path.join(root, 'dist-electron');
fs.mkdirSync(outDir, { recursive: true });

// Keep pdf.js worker synced into public/pdfjs and dist/pdfjs for Electron file:// loading
const pdfWorkerSrc = path.join(root, 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs');
if (fs.existsSync(pdfWorkerSrc)) {
  const pubPdfDir = path.join(root, 'public', 'pdfjs');
  fs.mkdirSync(pubPdfDir, { recursive: true });
  fs.copyFileSync(pdfWorkerSrc, path.join(pubPdfDir, 'pdf.worker.min.mjs'));
  const distPdfDir = path.join(root, 'dist', 'pdfjs');
  if (fs.existsSync(path.join(root, 'dist'))) {
    fs.mkdirSync(distPdfDir, { recursive: true });
    fs.copyFileSync(pdfWorkerSrc, path.join(distPdfDir, 'pdf.worker.min.mjs'));
  }
}

await Promise.all([
  build({
    entryPoints: [path.join(root, 'electron', 'main.ts')],
    outfile: path.join(outDir, 'main.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    sourcemap: false,
    logLevel: 'info',
  }),
  build({
    entryPoints: [path.join(root, 'electron', 'preload.ts')],
    outfile: path.join(outDir, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    sourcemap: false,
    logLevel: 'info',
  }),
]);
