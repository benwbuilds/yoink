/** The model always works on a 1024 × 1024 image. */
export const SIZE = 1024;

const RADIUS = 4;
const EPSILON = 4e-4;
/** Mask values around this level become the edge. */
const EDGE = 0.45;
/** How abruptly the edge goes from clear to solid. */
const SHARPNESS = 5;

const luma = (d: Uint8ClampedArray, i: number) =>
  (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;

/** Averages each value with its neighbours, across and then down. */
function blur(input: Float32Array): Float32Array {
  const across = new Float32Array(input.length);
  const output = new Float32Array(input.length);
  const pass = (from: Float32Array, to: Float32Array, step: number, line: number) => {
    for (let l = 0; l < SIZE; l++) {
      const start = l * line;
      let sum = 0;
      let count = 0;
      for (let i = 0; i < RADIUS; i++) (sum += from[start + i * step]), count++;
      for (let i = 0; i < SIZE; i++) {
        if (i + RADIUS < SIZE) (sum += from[start + (i + RADIUS) * step]), count++;
        if (i - RADIUS > 0) (sum -= from[start + (i - RADIUS - 1) * step]), count--;
        to[start + i * step] = sum / count;
      }
    }
  };
  pass(input, across, 1, SIZE);
  pass(across, output, SIZE, 1);
  return output;
}

/**
 * Combines the normal and mirrored results. Where they agree this averages
 * them. Where they disagree it keeps the part that either one found.
 */
export function merge(normal: Uint8ClampedArray, mirrored: Uint8ClampedArray): Float32Array {
  const mask = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      const a = normal[i * 4 + 3] / 255;
      const b = mirrored[(y * SIZE + SIZE - 1 - x) * 4 + 3] / 255;
      const gap = Math.abs(a - b);
      mask[i] = (a + b) / 2 + (gap / 2) * Math.min(1, gap / 0.3);
    }
  }
  return mask;
}

/**
 * A guided filter: near the mask's edge, it models the mask as a function of
 * the picture's brightness. Applying that at full size makes the cutout follow
 * the picture's own edges instead of a stretched, blurry mask.
 */
export function createRefiner(mask: Float32Array, small: Uint8ClampedArray, width: number, height: number) {
  const n = SIZE * SIZE;
  const guide = new Float32Array(n);
  const guide2 = new Float32Array(n);
  const product = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const g = luma(small, i * 4);
    guide[i] = g;
    guide2[i] = g * g;
    product[i] = g * mask[i];
  }
  const meanG = blur(guide);
  const meanM = blur(mask);
  const meanG2 = blur(guide2);
  const meanGM = blur(product);
  const slope = new Float32Array(n);
  const offset = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    slope[i] = (meanGM[i] - meanG[i] * meanM[i]) / (meanG2[i] - meanG[i] * meanG[i] + EPSILON);
    offset[i] = meanM[i] - slope[i] * meanG[i];
  }
  const slopes = blur(slope);
  const offsets = blur(offset);
  const clamp = (v: number) => Math.min(SIZE - 1, Math.max(0, v));

  /** Applies the refined mask to some full-size rows, starting at `top`. */
  return (rows: ImageData, top: number) => {
    const { data } = rows;
    for (let y = 0; y < rows.height; y++) {
      const v = clamp(((top + y + 0.5) * SIZE) / height - 0.5);
      const y0 = Math.floor(v);
      const fy = v - y0;
      const r0 = y0 * SIZE;
      const r1 = Math.min(SIZE - 1, y0 + 1) * SIZE;
      for (let x = 0; x < width; x++) {
        const u = clamp(((x + 0.5) * SIZE) / width - 0.5);
        const x0 = Math.floor(u);
        const x1 = Math.min(SIZE - 1, x0 + 1);
        const fx = u - x0;
        const at = (f: Float32Array) =>
          (f[r0 + x0] * (1 - fx) + f[r0 + x1] * fx) * (1 - fy) +
          (f[r1 + x0] * (1 - fx) + f[r1 + x1] * fx) * fy;
        const i = (y * width + x) * 4;
        const alpha = (at(slopes) * luma(data, i) + at(offsets) - EDGE) * SHARPNESS + 0.5;
        data[i + 3] *= Math.min(1, Math.max(0, alpha));
      }
    }
  };
}
