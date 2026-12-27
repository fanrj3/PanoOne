// Offline only. Keep decoding, pixel readback and color quantization out of
// the startup WebView. Normal builds use the checked-in MP4 and poster.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";

const source = fileURLToPath(new URL("./startup/earth-source.mp4", import.meta.url));
const video = fileURLToPath(new URL("../../public/startup/earth-loop.mp4", import.meta.url));
const poster = fileURLToPath(new URL("../../public/startup/earth-poster.webp", import.meta.url));
const width = 356, height = 200; // 3 CSS pixels per cell on the 900×600 start window, with cover cropping.
const fps = 30, frames = 67 * fps;
const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(n => (n + 0.5) / 16);
const strength = 0.7;
const blend = 0.32 + 0.68 * strength;
const saturation = 1.06 + 0.18 * strength;
const step = 255 / (Math.round(8 - 6 * strength) - 1);

function quantize(input, threshold) {
  const channel = Math.max(0, Math.min(255, input));
  const scaled = channel / step;
  const level = Math.floor(scaled) + (scaled % 1 > threshold ? 1 : 0);
  return channel + (level * step - channel) * blend;
}

function dither(rgb) {
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 3) {
      const t = bayer[(y % 4) * 4 + x % 4];
      const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      rgb[i] = quantize(luma + (r - luma) * saturation, t);
      rgb[i + 1] = quantize(luma + (g - luma) * saturation, t);
      rgb[i + 2] = quantize(luma + (b - luma) * saturation, t);
    }
  }
}

async function* transform(chunks) {
  const frame = new Uint8ClampedArray(width * height * 3);
  let offset = 0, index = 0, first;
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.length;) {
      const size = Math.min(chunk.length - start, frame.length - offset);
      frame.set(chunk.subarray(start, start + size), offset);
      offset += size;
      start += size;
      if (offset !== frame.length) continue;
      // Ease back to the opening horizon before quantization so the Bayer
      // grid stays sharp through the join and the clip retains its duration.
      first ??= frame.slice();
      if (index >= frames - fps) {
        const t = (index + 1 - (frames - fps)) / fps;
        const weight = t * t * (3 - 2 * t);
        for (let i = 0; i < frame.length; i++) frame[i] += (first[i] - frame[i]) * weight;
      }
      dither(frame);
      yield Buffer.from(frame);
      offset = 0;
      index++;
    }
  }
  if (index !== frames || offset) throw new Error(`Expected ${frames} complete frames, decoded ${index}`);
}

const decoder = spawn("ffmpeg", ["-v", "error", "-i", source, "-an",
  "-vf", `scale=480:269:flags=bilinear,scale=${width}:${height}:flags=neighbor`,
  "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { stdio: ["ignore", "pipe", "inherit"] });
// Two pixels per cell keep chroma samples aligned on H.264's 4:2:0 grid.
const encoder = spawn("ffmpeg", ["-v", "error", "-y", "-pix_fmt", "rgb24",
  "-s", `${width}x${height}`, "-r", String(fps), "-f", "rawvideo", "-i", "pipe:0",
  "-an", "-vf", "scale=iw*2:ih*2:flags=neighbor:out_color_matrix=bt709",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709",
  "-colorspace", "bt709", "-crf", "29", "-g", "60", "-preset", "slow", "-movflags", "+faststart", video],
  { stdio: ["pipe", "ignore", "inherit"] });
await Promise.all([
  ...[decoder, encoder].map(async child => {
    const [code] = await once(child, "exit");
    if (code !== 0) throw new Error(`FFmpeg exited with code ${code}`);
  }),
  pipeline(decoder.stdout, transform, encoder.stdin),
]);
const still = execFileSync("ffmpeg", ["-v", "error", "-ss", "26", "-i", video,
  "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);
execFileSync("cwebp", ["-quiet", "-q", "95", "-o", poster, "--", "-"], { input: still });
