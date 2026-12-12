// Minimal Mapbox Vector Tile (spec 2.1) encoder for fixtures: line features
// with properties, which is what Mapillary's `sequence` layer holds. Enough for
// mapbox_vector_tile.decode in the 0.6.6 discovery runtime (fetch.py).
const EXTENT = 4096;

function varint(value) {
  let number = BigInt(value);
  if (number < 0n) throw new RangeError("varint must be non-negative");
  const bytes = [];
  do {
    let byte = Number(number & 0x7fn);
    number >>= 7n;
    if (number > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (number > 0n);
  return Buffer.from(bytes);
}

const tag = (field, wire) => varint((field << 3) | wire);
const varintField = (field, value) => Buffer.concat([tag(field, 0), varint(value)]);
const bytesField = (field, buffer) => Buffer.concat([tag(field, 2), varint(buffer.length), buffer]);
const packedField = (field, numbers) => bytesField(field, Buffer.concat(numbers.map(varint)));
const zigzag = (n) => (n << 1) ^ (n >> 31);
const command = (id, count) => (id & 0x7) | (count << 3);

function valueMessage(value) {
  if (typeof value === "string") return bytesField(1, Buffer.from(value, "utf8"));
  if (typeof value === "boolean") return varintField(7, value ? 1 : 0);
  if (Number.isInteger(value)) {
    return value >= 0 ? varintField(5, value) : varintField(6, (BigInt(-value) << 1n) - 1n);
  }
  const double = Buffer.alloc(8);
  double.writeDoubleLE(value);
  return Buffer.concat([tag(3, 1), double]);
}

function lineGeometry(points) {
  const [[x0, y0], ...rest] = points;
  const commands = [command(1, 1), zigzag(x0), zigzag(y0), command(2, rest.length)];
  let [x, y] = [x0, y0];
  for (const [nx, ny] of rest) {
    commands.push(zigzag(nx - x), zigzag(ny - y));
    [x, y] = [nx, ny];
  }
  return commands;
}

/**
 * Encodes a tile.
 * @param {Array<{name: string, features: Array<{id?: number, properties: object, line: number[][]}>}>} layers
 *   Line coordinates are tile-local integers in [0, 4096].
 */
export function encodeTile(layers) {
  return Buffer.concat(layers.map((layer) => {
    const keys = [];
    const values = [];
    const index = (list, item, same) => {
      const found = list.findIndex((existing) => same(existing, item));
      if (found >= 0) return found;
      list.push(item);
      return list.length - 1;
    };
    const features = layer.features.map((feature) => {
      const tags = Object.entries(feature.properties).flatMap(([name, value]) => [
        index(keys, name, (a, b) => a === b),
        index(values, value, (a, b) => a === b && typeof a === typeof b),
      ]);
      return bytesField(2, Buffer.concat([
        ...(feature.id == null ? [] : [varintField(1, feature.id)]),
        packedField(2, tags),
        varintField(3, 2),
        packedField(4, lineGeometry(feature.line)),
      ]));
    });
    return bytesField(3, Buffer.concat([
      varintField(15, 2),
      bytesField(1, Buffer.from(layer.name, "utf8")),
      ...features,
      ...keys.map((name) => bytesField(3, Buffer.from(name, "utf8"))),
      ...values.map((value) => bytesField(4, valueMessage(value))),
      varintField(5, EXTENT),
    ]));
  }));
}

// Web Mercator tile coordinates, as mercantile.tile computes them.
export function tileOf(lon, lat, zoom) {
  const n = 2 ** zoom;
  const x = Math.floor(((lon + 180) / 360) * n);
  const rad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return { x, y, z: zoom };
}

// A point's position inside its tile, in tile-local units.
export function tileLocal(lon, lat, { x, y, z }) {
  const n = 2 ** z;
  const rad = (lat * Math.PI) / 180;
  const fx = ((lon + 180) / 360) * n - x;
  const fy = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n - y;
  const clamp = (value) => Math.min(EXTENT, Math.max(0, Math.round(value * EXTENT)));
  return [clamp(fx), clamp(fy)];
}
