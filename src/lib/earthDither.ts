/** Fixed quantization from the supplied page; the media scrim is CSS. */
export const START_EARTH_DITHER = Object.freeze({
  filter: "dither",
  palette: "original",
  strength: 70,
  size: 8,
  spacing: 8,
} as const);

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const SAMPLE_LONG_SIDE = 480;
const PIXEL_SIZE = 3;
const PATTERN_SCALE = 1;
const STRENGTH = START_EARTH_DITHER.strength / 100;
const LEVELS = Math.round(8 - 6 * STRENGTH);
const BLEND = 0.32 + 0.68 * STRENGTH;
const SATURATION_GAIN = 1.06 + 0.18 * STRENGTH;
const clampChannel = (value: number) => Math.max(0, Math.min(255, value));

function quantize(channel: number, threshold: number) {
  const scaled = channel / 255 * (LEVELS - 1);
  const floor = Math.floor(scaled);
  const quantized = floor + (scaled - floor > threshold ? 1 : 0);
  return channel + (quantized / (LEVELS - 1) * 255 - channel) * BLEND;
}

/** Reuses the small source and block buffers; no full-resolution pixel read. */
export function createEarthDitherRenderer(canvas: HTMLCanvasElement) {
  const output = canvas.getContext("2d");
  const sampleCanvas = document.createElement("canvas");
  const sample = sampleCanvas.getContext("2d", { willReadFrequently: true });
  const blocksCanvas = document.createElement("canvas");
  const blocks = blocksCanvas.getContext("2d");
  if (!output || !sample || !blocks) return null;
  let blockImage: ImageData | null = null;

  return (source: CanvasImageSource, sourceWidth: number, sourceHeight: number, width: number, height: number) => {
    if (!sourceWidth || !sourceHeight || width < 1 || height < 1) return false;
    const aspect = sourceWidth / sourceHeight;
    const sampleWidth = Math.max(1, Math.round(aspect >= 1 ? SAMPLE_LONG_SIDE : SAMPLE_LONG_SIDE * aspect));
    const sampleHeight = Math.max(1, Math.round(aspect >= 1 ? SAMPLE_LONG_SIDE / aspect : SAMPLE_LONG_SIDE));
    if (sampleCanvas.width !== sampleWidth || sampleCanvas.height !== sampleHeight) {
      sampleCanvas.width = sampleWidth;
      sampleCanvas.height = sampleHeight;
    }
    sample.fillStyle = "#fff";
    sample.fillRect(0, 0, sampleWidth, sampleHeight);
    sample.drawImage(source, 0, 0, sampleWidth, sampleHeight);
    const input = sample.getImageData(0, 0, sampleWidth, sampleHeight).data;

    const columns = Math.max(1, Math.ceil(width / PIXEL_SIZE));
    const rows = Math.max(1, Math.ceil(height / PIXEL_SIZE));
    if (blocksCanvas.width !== columns || blocksCanvas.height !== rows || !blockImage) {
      blocksCanvas.width = columns;
      blocksCanvas.height = rows;
      blockImage = blocks.createImageData(columns, rows);
    }
    const destination = blockImage.data;
    const boxAspect = width / height;
    const coverX = Math.min(1, boxAspect / aspect);
    const coverY = Math.min(1, aspect / boxAspect);
    for (let row = 0; row < rows; row++) {
      const v = ((row + 0.5) * PIXEL_SIZE / height - 0.5) * coverY + 0.5;
      const sy = Math.max(0, Math.min(sampleHeight - 1, Math.floor(v * sampleHeight)));
      for (let column = 0; column < columns; column++) {
        const u = ((column + 0.5) * PIXEL_SIZE / width - 0.5) * coverX + 0.5;
        const sx = Math.max(0, Math.min(sampleWidth - 1, Math.floor(u * sampleWidth)));
        const from = (sy * sampleWidth + sx) * 4;
        const r = input[from], g = input[from + 1], b = input[from + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const matrixX = Math.floor(column / PATTERN_SCALE) % 4;
        const matrixY = Math.floor(row / PATTERN_SCALE) % 4;
        const threshold = (BAYER[matrixY * 4 + matrixX] + 0.5) / 16;
        const to = (row * columns + column) * 4;
        destination[to] = quantize(clampChannel(luma + (r - luma) * SATURATION_GAIN), threshold);
        destination[to + 1] = quantize(clampChannel(luma + (g - luma) * SATURATION_GAIN), threshold);
        destination[to + 2] = quantize(clampChannel(luma + (b - luma) * SATURATION_GAIN), threshold);
        destination[to + 3] = 255;
      }
    }
    blocks.putImageData(blockImage, 0, 0);
    const scale = Math.min(window.devicePixelRatio || 1, 1.6, 2048 / Math.max(width, height));
    const outputWidth = Math.max(1, Math.round(width * scale));
    const outputHeight = Math.max(1, Math.round(height * scale));
    if (canvas.width !== outputWidth || canvas.height !== outputHeight) {
      canvas.width = outputWidth;
      canvas.height = outputHeight;
    }
    output.imageSmoothingEnabled = false;
    output.drawImage(blocksCanvas, 0, 0, outputWidth, outputHeight);
    canvas.dataset.ready = "true";
    return true;
  };
}
