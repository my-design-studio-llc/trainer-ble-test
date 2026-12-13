import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'ride/js/app.js'), 'utf8');
const precache = new Set(JSON.parse(sw.match(/const PRECACHE = (\[[\s\S]*?\]);/)[1].replace(/'/g, '"').replace(/,\s*\]/, ']')));

test('the offline worker and the app carry the same version', () => {
  const v = (s) => s.match(/const VERSION = '([^']+)'/)[1];
  assert.equal(v(sw), v(app));
});

test('every file the app loads is saved for offline use, and every saved file exists', () => {
  const walk = (dir) =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const p = `${dir}/${e.name}`;
      return e.isDirectory() ? walk(p) : [p];
    });
  // Textures are fetched only by the land cover demo, and saved as they load.
  const appFiles = walk('ride').filter((p) => !p.startsWith('ride/textures/') && !p.endsWith('/LICENSE'));
  const routeFiles = [...app.matchAll(/(?:src|features): '\.\.\/(samples\/[^']+)'/g)].map((m) => m[1]);
  assert.ok(routeFiles.length >= 8);
  for (const f of [...appFiles, ...routeFiles]) assert.ok(precache.has(f), `${f} missing from sw.js PRECACHE`);
  for (const f of precache) if (!f.endsWith('/') && f !== './') assert.ok(fs.existsSync(path.join(root, f)), `${f} in PRECACHE does not exist`);
});
