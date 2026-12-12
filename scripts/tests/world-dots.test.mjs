import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';

const output = path.resolve('.integration/world-dots-check');
await fs.mkdir(output, { recursive: true });
await build({ entryPoints: ['src/lib/worldDots.ts'], outfile: path.join(output, 'world-dots.mjs'), bundle: true, platform: 'node', format: 'esm', alias: { '@': path.resolve('src') } });
const { WORLD_LAND, WORLD_WIDTH, WORLD_HEIGHT, projectWorld, visibleWorldCoordinate, worldFocusTransform, worldCountryCode } = await import(pathToFileURL(path.join(output, 'world-dots.mjs')));

test('real land mask retains pinned provenance and a bounded single-path dot set', () => {
  assert.equal(WORLD_LAND.source, 'Natural Earth 1:110m Land');
  assert.equal(WORLD_LAND.revision, 'ca96624a56bd078437bca8184e78163e5039ad19');
  assert.equal(WORLD_LAND.dots, 2472);
  assert.equal((WORLD_LAND.d.match(/M/g) || []).length, WORLD_LAND.dots);
  assert(WORLD_LAND.d.length < 40000);
});
test('real country polygons identify observed mainland positions and preserve sea fallback', () => {
  assert.equal(worldCountryCode(-74.006, 40.713), 'US');
  assert.equal(worldCountryCode(116.4, 39.9), 'CN');
  assert.equal(worldCountryCode(16.37, 48.21), 'AT');
  assert.equal(worldCountryCode(178.2, -17.8), 'FJ');
  assert.equal(worldCountryCode(0, 0), null);
});
test('projection never clamps polar observations into false locations; focus stays bounded', () => {
  assert.deepEqual(projectWorld(-180, 85), [0, 0]);
  assert.deepEqual(projectWorld(180, -60), [WORLD_WIDTH, WORLD_HEIGHT]);
  assert.equal(visibleWorldCoordinate(0, 86), false);
  assert.equal(visibleWorldCoordinate(0, -61), false);
  assert.equal(visibleWorldCoordinate(181, 0), false);
  for (const [longitude, latitude] of [[178, -18], [-74, 41], [-179, 80]]) {
    const { tx, ty, scale } = worldFocusTransform(longitude, latitude, true);
    const [x, y] = projectWorld(longitude, latitude);
    assert.equal(scale, 2.6); assert(x * scale + tx >= 0 && x * scale + tx <= WORLD_WIDTH);
    assert(y * scale + ty >= 0 && y * scale + ty <= WORLD_HEIGHT);
    assert(tx <= 0 && tx >= WORLD_WIDTH * (1 - scale)); assert(ty <= 0 && ty >= WORLD_HEIGHT * (1 - scale));
  }
});
