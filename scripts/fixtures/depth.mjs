// Synthetic Google depth payloads in the format 0.6.6 decodes with streetlevel
// 0.12.13 (mapillary-runtime/depth_maps.py): base64url of an 8-byte header
// (header size, plane count, width, height, offset; little-endian uint16), one
// plane index per pixel, then each plane as four float32 (normal x, y, z, distance).
// Plane 0 is the sky, which has no distance.

const PLANES = [
  [0, 0, 0, 0],
  [0, 0, 1, 2.5], // the ground, 2.5 m below the camera
  [1, 0, 0, 12], // a wall 12 m away
  [0, 1, 0, 30], // a building front 30 m away
];

export function depthPayload({ width = 64, height = 32, planes = PLANES } = {}) {
  const offset = 8;
  const buffer = Buffer.alloc(offset + width * height + planes.length * 16);
  buffer[0] = offset;
  buffer.writeUInt16LE(planes.length, 1);
  buffer.writeUInt16LE(width, 3);
  buffer.writeUInt16LE(height, 5);
  buffer.writeUInt16LE(offset, 7);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let plane = 0;
      if (y >= height / 2) plane = 1;
      else if (y >= height / 4) plane = x < width / 2 ? 2 : 3;
      buffer[offset + y * width + x] = plane;
    }
  }
  planes.forEach((values, index) => {
    values.forEach((value, part) => buffer.writeFloatLE(value, offset + width * height + index * 16 + part * 4));
  });
  return buffer.toString("base64url");
}
