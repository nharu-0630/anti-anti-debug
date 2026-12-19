// Builds dist/anti-anti-debug-v<version>.zip with only the files the
// extension needs at runtime. Requires the `zip` command.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const distDir = join(root, 'dist');
mkdirSync(distDir, { recursive: true });
const zipPath = join(distDir, `anti-anti-debug-v${manifest.version}.zip`);
rmSync(zipPath, { force: true });

const entries = [
  'manifest.json',
  'src',
  '_locales',
  'icons',
  'LICENSE',
  'README.md',
  'README.ja.md',
];
execFileSync('zip', ['-r', zipPath, ...entries], { cwd: root, stdio: 'inherit' });
console.log(`Wrote ${zipPath}`);
