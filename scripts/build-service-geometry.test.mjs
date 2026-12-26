import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildGsvPluginVendor, buildServiceGeometry } from './build-service-geometry.mjs';
import * as bundled from '../sdk/node/src/vendor/jsts.bundle.mjs';
import * as original from '../service-runtime/geometry/jsts.entry.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const geometry = {
  type: 'Polygon',
  coordinates: [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
    [[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]]],
};
const overlapping = { type: 'Polygon', coordinates: [[[3, 0], [6, 0], [6, 3], [3, 3], [3, 0]]] };

test('geometry vendor is deterministic and isolates pure geometry dependencies', () => {
  const result = buildServiceGeometry(root, { check: true });
  assert.equal(Object.keys(bundled).length, 16);
  assert.equal(result.moduleInputs, 242);
  assert.equal(result.jstsInputs, 240);
  assert.ok(result.bytes < 700_000);
  const contents = readFileSync(join(root, 'sdk/node/src/vendor/jsts.bundle.mjs'), 'utf8');
  assert.doesNotMatch(contents, /import\.meta|new\s+Worker\s*\(|new\s+URL\s*\(/);
  assert.match(contents, /JSTS 2\.12\.1 \(\(EDL-1\.0 OR EPL-1\.0\)\)/);
  assert.match(contents, /fastpriorityqueue/);
});

test('geometry consumers share vendor constructors and preserve locator/overlay behavior', async () => {
  // The service runtime's old path re-exports the SDK vendor, so both see one set of constructors.
  const again = await import('../service-runtime/geometry/jsts.bundle.mjs');
  assert.equal(again.Coordinate, bundled.Coordinate);
  assert.equal(again.GeoJSONReader, bundled.GeoJSONReader);
  const polygon = new bundled.GeoJSONReader().read(geometry);
  const locator = new bundled.IndexedPointInAreaLocator(polygon);
  assert.equal(locator.locate(new bundled.Coordinate(3, 3)), bundled.Location.INTERIOR);
  assert.equal(locator.locate(new bundled.Coordinate(1.5, 1.5)), bundled.Location.EXTERIOR);
  assert.equal(bundled.OverlayOp.intersection(polygon, polygon).getArea(), 15);
  assert.deepEqual(new bundled.GeoJSONWriter().write(polygon), geometry);
});

test('GSV plugin vendor is current and matches the original packages', async () => {
  const result = buildGsvPluginVendor(root, { check: true });
  assert.equal(result.moduleInputs, 4);
  assert.ok(result.bytes < 400_000);
  const contents = readFileSync(join(root, 'plugins/panoone.gsv/vendor/geo-libs.bundle.mjs'), 'utf8');
  assert.match(contents, /proj4 \d+\.\d+\.\d+ \(MIT\)/);
  assert.match(contents, /geographiclib-geodesic \d+\.\d+\.\d+ \(MIT\)/);
  const vendor = await import('../plugins/panoone.gsv/vendor/geo-libs.bundle.mjs');
  const servicePackage = createRequire(join(root, 'service-runtime/package.json'));
  const load = async (name) => {
    const namespace = await import(pathToFileURL(servicePackage.resolve(name)).href);
    return namespace.default ?? namespace;
  };
  const [proj4, tilebelt, geographiclib] = await Promise.all([load('proj4'), load('@mapbox/tilebelt'), load('geographiclib-geodesic')]);
  const utm = '+proj=utm +zone=55 +south +datum=WGS84 +units=m +no_defs';
  assert.deepEqual(vendor.proj4('EPSG:4326', utm, [144.96, -37.81]), proj4('EPSG:4326', utm, [144.96, -37.81]));
  assert.deepEqual(vendor.tilebelt.tileToBBOX([7360, 5019, 13]), tilebelt.tileToBBOX([7360, 5019, 13]));
  const inverse = (library) => library.Geodesic.WGS84.Inverse(-37.81, 144.96, -37.8, 144.97);
  assert.deepEqual(inverse(vendor.geographiclib), inverse(geographiclib));
});

function plainGeometryResult(namespace) {
  const { GeoJSONReader, GeoJSONWriter, IsValidOp, UnaryUnionOp, RelateOp, OverlayOp,
    TopologyPreservingSimplifier, Coordinate, IndexedPointInAreaLocator, PointLocator } = namespace;
  const reader = new GeoJSONReader();
  const writer = new GeoJSONWriter();
  const polygon = reader.read(geometry);
  const other = reader.read(overlapping);
  const plain = (value) => { value.normalize(); return writer.write(value); };
  const collection = reader.read({ type: 'GeometryCollection', geometries: [geometry, overlapping] });
  const points = [[0, 0], [1.5, 1.5], [3, 3], [5, 5]].map(([x, y]) => new Coordinate(x, y));
  const indexed = new IndexedPointInAreaLocator(polygon);
  const ordinary = new PointLocator();
  const intersection = OverlayOp.intersection(polygon, other);
  const union = UnaryUnionOp.union(collection);
  return {
    roundTrip: writer.write(polygon),
    valid: new IsValidOp(polygon).isValid(),
    invalid: new IsValidOp(reader.read({ type: 'Polygon', coordinates: [[[0, 0], [4, 4], [4, 0], [0, 4], [0, 0]]] })).isValid(),
    intersects: RelateOp.intersects(polygon, other),
    contains: RelateOp.contains(polygon, reader.read({ type: 'Point', coordinates: [3, 3] })),
    indexed: points.map(point => indexed.locate(point)),
    ordinary: points.map(point => ordinary.locate(point, polygon)),
    intersectionArea: intersection.getArea(),
    unionArea: union.getArea(),
    intersection: plain(intersection),
    union: plain(union),
    simplified: plain(TopologyPreservingSimplifier.simplify(polygon, 0.01)),
  };
}

test('bundle matches independent original-package geometry results', () => {
  assert.notEqual(bundled.Coordinate, original.Coordinate);
  const actual = plainGeometryResult(bundled);
  assert.equal(actual.valid, true);
  assert.equal(actual.invalid, false);
  assert.equal(actual.intersectionArea, 3);
  assert.equal(actual.unionArea, 21);
  assert.deepEqual(actual, plainGeometryResult(original));
});

test('runtime imports and desktop/Docker resources include one geometry vendor and original notices', () => {
  const directImports = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (['node_modules', '.integration', 'geometry'].includes(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.js') && /from\s*['"]jsts\//.test(readFileSync(path, 'utf8'))) directImports.push(relative(root, path));
    }
  };
  walk(join(root, 'service-runtime'));
  assert.deepEqual(directImports, []);
  const resources = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8')).bundle.resources;
  assert.equal(resources['../service-runtime/geometry/jsts.bundle.mjs'], 'service-runtime/geometry/jsts.bundle.mjs');
  assert.equal(resources['../sdk/node/src/'], 'sdk/node/src/');
  assert.equal(resources['../plugins/panoone.gsv'], undefined);
  assert.equal(resources['../plugins/panoone.mapillary'], 'plugins/panoone.mapillary');
  assert.equal(resources['../service-runtime/node_modules/jsts/'], 'service-runtime/node_modules/jsts/');
  assert.equal(resources['../service-runtime/node_modules/fastpriorityqueue/'], 'service-runtime/node_modules/fastpriorityqueue/');
  const dockerfile = readFileSync(join(root, 'service-runtime/Dockerfile'), 'utf8');
  assert.match(dockerfile, /^COPY geometry\/ \.\/geometry\/$/m);
  assert.match(dockerfile, /^COPY --from=sdk node\/src\/ \/sdk\/node\/src\/$/m);
  assert.doesNotMatch(dockerfile, /^COPY --from=plugins panoone\.gsv\/ \/plugins\/panoone\.gsv\/$/m);
  assert.match(readFileSync(join(root, 'service-runtime/docker-compose.yml'), 'utf8'), /additional_contexts:\s+sdk: \.\.\/sdk\s+schemas: \.\.\/schemas/);
  assert.match(dockerfile, /^RUN npm ci --omit=dev$/m);
});
