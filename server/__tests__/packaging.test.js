import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Every local module the published CLI can load must be in the npm package.
// Regression: server/session.js was missing from package.json "files", so a
// global install crashed the dashboard with ERR_MODULE_NOT_FOUND.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;

const toPosix = (p) => p.split(path.sep).join('/');

function reachableModules(entries) {
  const seen = new Set();
  const queue = entries.map((e) => path.resolve(ROOT, e));
  while (queue.length > 0) {
    const file = queue.pop();
    const rel = toPosix(path.relative(ROOT, file));
    if (seen.has(rel)) continue;
    seen.add(rel);
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(IMPORT_RE)) {
      const target = path.resolve(path.dirname(file), match[1]);
      if (!fs.existsSync(target)) {
        throw new Error(`${rel} imports missing file ${match[1]}`);
      }
      queue.push(target);
    }
  }
  return [...seen].sort();
}

function packedFiles() {
  const out = execSync('npm pack --dry-run --json --ignore-scripts', {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [pack] = JSON.parse(out);
  return new Set(pack.files.map((f) => toPosix(f.path)));
}

describe('npm package contents', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const entries = Object.values(pkg.bin);

  test('the import walker sees the CLI, the server and its session module', () => {
    const modules = reachableModules(entries);
    expect(modules).toEqual(expect.arrayContaining([
      'bin/securevault.js',
      'bin/run.js',
      'server/index.js',
      'server/app.js',
      'server/session.js',
    ]));
  });

  test('includes every module reachable from the bin entry points', () => {
    const packed = packedFiles();
    const missing = reachableModules(entries).filter((m) => !packed.has(m));
    expect(missing).toEqual([]);
  }, 60000);
});
