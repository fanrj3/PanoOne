import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(root, 'scripts/assets/natural-earth/ne_110m_land.geojson'));
const sha256 = createHash('sha256').update(source).digest('hex');
if (sha256 !== '9e0729ee253ca7d7a5c4ae9395fb1902264c5377c52e224d13dd85010e2835d9') throw Error('natural_earth_source_hash_changed');
const geojson = JSON.parse(source);
const polygons = geojson.features.flatMap(({ geometry }) => geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : []);
function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const lands = polygons.map(rings => ({ rings, west: Math.min(...rings[0].map(point => point[0])), east: Math.max(...rings[0].map(point => point[0])), south: Math.min(...rings[0].map(point => point[1])), north: Math.max(...rings[0].map(point => point[1])) }));
const width = 720, height = 290, west = -180, east = 180, south = -60, north = 85, spacing = 5, radius = 1.1;
const round = value => Number(value.toFixed(2));
let dots = 0, d = '';
for (let row = 0, y = spacing / 2; y < height; row++, y += spacing) {
  for (let x = spacing / 2 + (row % 2 ? spacing / 2 : 0); x < width; x += spacing) {
    const lon = west + x / width * (east - west), lat = north - y / height * (north - south);
    if (!lands.some(land => lon >= land.west && lon <= land.east && lat >= land.south && lat <= land.north && inRing([lon, lat], land.rings[0]) && !land.rings.slice(1).some(hole => inRing([lon, lat], hole)))) continue;
    // Round linecaps turn a .01-unit segment into a dot. One stroke path keeps
    // both the source payload and SVG element count small.
    d += `M${round(x)},${round(y)}h.01`;
    dots++;
  }
}
const output = { width, height, west, east, south, north, dots, radius, d, source: 'Natural Earth 1:110m Land', revision: 'ca96624a56bd078437bca8184e78163e5039ad19', sha256 };
const target = path.join(root, 'src/assets/geo/world-land-dots.json');
const content = JSON.stringify(output) + '\n';
const countrySource = fs.readFileSync(path.join(root, 'scripts/assets/natural-earth/ne_110m_admin_0_countries.geojson'));
if (createHash('sha256').update(countrySource).digest('hex') !== '6866c877d39cba9c357620878839b336d569f8c662d3cfab4cb1dbe2d39c977f') throw Error('natural_earth_countries_hash_changed');
const countries = JSON.parse(countrySource).features.flatMap(({ geometry, properties }) => {
  const code = /^[A-Z]{2}$/.test(properties.ISO_A2_EH) ? properties.ISO_A2_EH : properties.ISO_A2;
  if (!/^[A-Z]{2}$/.test(code)) return [];
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
  return polygons.map(rings => {
    const coordinates = rings.map(ring => ring.map(([lon, lat]) => [round(lon), round(lat)]));
    const exterior = coordinates[0];
    return [code, [Math.min(...exterior.map(p => p[0])), Math.min(...exterior.map(p => p[1])), Math.max(...exterior.map(p => p[0])), Math.max(...exterior.map(p => p[1]))], coordinates];
  });
});
const countryTarget = path.join(root, 'src/assets/geo/world-country-lookup.json');
const countryContent = JSON.stringify(countries) + '\n';
if (process.argv.includes('--check')) {
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content) throw Error('world_dots_asset_stale');
  if (!fs.existsSync(countryTarget) || fs.readFileSync(countryTarget, 'utf8') !== countryContent) throw Error('world_country_asset_stale');
} else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); fs.writeFileSync(countryTarget, countryContent); }
console.log(JSON.stringify({ dots, bytes: Buffer.byteLength(content), countryPolygons: countries.length, countryBytes: Buffer.byteLength(countryContent), verifiedSource: true }));
