/** The model always works on a 1024 × 1024 image. */
export const SIZE = 1024;
export const COUNT = SIZE * SIZE;

const EPSILON = 4e-4;
/** Mask values around this level become the edge. */
const EDGE = 0.5;
/** How abruptly the edge goes from clear to solid. */
const SHARPNESS = 5;

const clamp = (v: number, low = 0, high = 1) => Math.min(high, Math.max(low, v));
const smoothstep = (from: number, to: number, v: number) => {
  const t = clamp((v - from) / (to - from));
  return t * t * (3 - 2 * t);
};

/** Averages each value with its neighbours, across and then down. */
export function blur(input: Float32Array, radius: number): Float32Array {
  const across = new Float32Array(COUNT);
  for (let start = 0; start < COUNT; start += SIZE) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < radius; i++) (sum += input[start + i]), count++;
    for (let i = 0; i < SIZE; i++) {
      if (i + radius < SIZE) (sum += input[start + i + radius]), count++;
      if (i - radius > 0) (sum -= input[start + i - radius - 1]), count--;
      across[start + i] = sum / count;
    }
  }
  // Going down one row at a time is much faster than one column at a time.
  const output = new Float32Array(COUNT);
  const sums = new Float64Array(SIZE);
  let count = 0;
  const addRow = (row: number, sign: number) => {
    const start = row * SIZE;
    for (let x = 0; x < SIZE; x++) sums[x] += sign * across[start + x];
    count += sign;
  };
  for (let y = 0; y < radius; y++) addRow(y, 1);
  for (let y = 0; y < SIZE; y++) {
    if (y + radius < SIZE) addRow(y + radius, 1);
    if (y - radius > 0) addRow(y - radius - 1, -1);
    const start = y * SIZE;
    for (let x = 0; x < SIZE; x++) output[start + x] = sums[x] / count;
  }
  return output;
}

/**
 * Combines the normal and mirrored results. Where they agree this averages
 * them. Where they disagree it keeps the part that either one found.
 */
export function merge(normal: Uint8ClampedArray, mirrored: Uint8ClampedArray): Float32Array {
  const mask = new Float32Array(COUNT);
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
 * Fills holes the model was unsure about. Pale areas on a pale background often
 * get these. Real gaps, such as between an arm and a body, score close to zero
 * and are left alone.
 */
export function fillHoles(mask: Float32Array) {
  const seen = new Uint8Array(COUNT);
  const stack = new Int32Array(COUNT);
  for (let first = 0; first < COUNT; first++) {
    if (seen[first] || mask[first] >= 0.5) continue;
    let size = 0;
    let sum = 0;
    let outside = false;
    stack[size++] = first;
    seen[first] = 1;
    for (let next = 0; next < size; next++) {
      const i = stack[next];
      const x = i % SIZE;
      sum += mask[i];
      if (x === 0 || x === SIZE - 1 || i < SIZE || i >= COUNT - SIZE) outside = true;
      for (const n of [x > 0 ? i - 1 : -1, x < SIZE - 1 ? i + 1 : -1, i - SIZE, i + SIZE]) {
        if (n >= 0 && n < COUNT && !seen[n] && mask[n] < 0.5) {
          seen[n] = 1;
          stack[size++] = n;
        }
      }
    }
    if (!outside && sum / size > 0.15) for (let i = 0; i < size; i++) mask[stack[i]] = 1;
  }
}

function times(a: Float32Array, b: Float32Array): Float32Array {
  const product = new Float32Array(COUNT);
  for (let i = 0; i < COUNT; i++) product[i] = a[i] * b[i];
  return product;
}

export function splitChannels(rgba: Uint8ClampedArray): Float32Array[] {
  return [0, 1, 2].map((c) => {
    const channel = new Float32Array(COUNT);
    for (let i = 0; i < COUNT; i++) channel[i] = rgba[i * 4 + c] / 255;
    return channel;
  });
}

/** The part of the guided filter that depends only on the picture. */
export function createGuide(rgb: Float32Array[], radius: number) {
  return {
    rgb,
    radius,
    means: rgb.map((c) => blur(c, radius)),
    products: [[0, 0], [0, 1], [0, 2], [1, 1], [1, 2], [2, 2]].map(([a, b]) => blur(times(rgb[a], rgb[b]), radius)),
  };
}

/**
 * Describes a mask near each point as a function of the picture's colour, by
 * solving a 3 × 3 system there. The result follows the picture's edges.
 */
export function guidedFilter(guide: ReturnType<typeof createGuide>, mask: Float32Array, epsilon: number) {
  const { rgb, radius } = guide;
  const [rr, rg, rb, gg, gb, bb] = guide.products;
  const [meanR, meanG, meanB] = guide.means;
  const meanM = blur(mask, radius);
  const [covR, covG, covB] = rgb.map((c) => blur(times(c, mask), radius));
  const [slopeR, slopeG, slopeB] = rgb.map(() => new Float32Array(COUNT));
  const offset = new Float32Array(COUNT);
  for (let i = 0; i < COUNT; i++) {
    const r = meanR[i];
    const g = meanG[i];
    const b = meanB[i];
    const m = meanM[i];
    const a11 = rr[i] - r * r + epsilon;
    const a12 = rg[i] - r * g;
    const a13 = rb[i] - r * b;
    const a22 = gg[i] - g * g + epsilon;
    const a23 = gb[i] - g * b;
    const a33 = bb[i] - b * b + epsilon;
    const v1 = covR[i] - r * m;
    const v2 = covG[i] - g * m;
    const v3 = covB[i] - b * m;
    const c11 = a22 * a33 - a23 * a23;
    const c12 = a13 * a23 - a12 * a33;
    const c13 = a12 * a23 - a13 * a22;
    const determinant = a11 * c11 + a12 * c12 + a13 * c13;
    const s1 = (c11 * v1 + c12 * v2 + c13 * v3) / determinant;
    const s2 = (c12 * v1 + (a11 * a33 - a13 * a13) * v2 + (a12 * a13 - a11 * a23) * v3) / determinant;
    const s3 = (c13 * v1 + (a12 * a13 - a11 * a23) * v2 + (a11 * a22 - a12 * a12) * v3) / determinant;
    slopeR[i] = s1;
    slopeG[i] = s2;
    slopeB[i] = s3;
    offset[i] = m - s1 * r - s2 * g - s3 * b;
  }
  return { slopes: [slopeR, slopeG, slopeB].map((s) => blur(s, radius)), offsets: blur(offset, radius) };
}

/** Spreads the colours of the chosen pixels outwards into the others. */
function spread(rgb: Float32Array[], chosen: Float32Array): { rgb: Float32Array[]; known: Float32Array } {
  const known = new Float32Array(COUNT);
  const result = rgb.map(() => new Float32Array(COUNT));
  // Nearby colours win; wider averages only fill in where there are none.
  for (const radius of [6, 14, 32]) {
    const weight = blur(chosen, radius);
    rgb.forEach((channel, c) => {
      const total = blur(times(channel, chosen), radius);
      for (let i = 0; i < COUNT; i++) {
        if (known[i] < 1 && weight[i] > 0.02) result[c][i] = total[i] / weight[i];
      }
    });
    for (let i = 0; i < COUNT; i++) if (weight[i] > 0.02) known[i] = 1;
  }
  return { rgb: result, known };
}

// Values stored for each point near the edge.
const SLOPE = 0; // 3 values
const OFFSET = 3;
const SUBJECT = 4; // 3 values
const BACKDROP = 7; // 3 values
const CLEAN = 10;
const FIELDS = 11;

/**
 * Works out how to cut the full-size picture. A guided filter makes the mask
 * follow the picture's own edges, using all three colours. Edge pixels are a
 * mix of subject and background, so the background's share is then removed.
 */
export function createRefiner(mask: Float32Array, small: Uint8ClampedArray, width: number, height: number, scale = 1) {
  const rgb = splitChannels(small);

  // Three pixels of the original picture, measured on the mask.
  const edge = clamp(Math.round((3 * scale * SIZE) / Math.max(width, height)), 4, 12);
  const wide = blur(mask, edge * 2);

  const { slopes, offsets } = guidedFilter(createGuide(rgb, 4), mask, EPSILON);

  // Sample colours a little way from the edge, where they are not mixed.
  const near = blur(mask, edge);
  const subject = spread(rgb, near.map((v, i) => (v > 0.97 && mask[i] > 0.9 ? 1 : 0)));
  const backdrop = spread(rgb, near.map((v, i) => (v < 0.03 && mask[i] < 0.1 ? 1 : 0)));

  const fields = new Float32Array(COUNT * FIELDS);
  /** 0 is background, 1 is subject and 2 needs working out. */
  const zone = new Uint8Array(COUNT);
  for (let i = 0; i < COUNT; i++) {
    zone[i] = wide[i] < 0.01 ? 0 : wide[i] > 0.99 ? 1 : 2;
    if (zone[i] < 2) continue;
    const f = i * FIELDS;
    for (let c = 0; c < 3; c++) {
      fields[f + SLOPE + c] = slopes[c][i];
      fields[f + SUBJECT + c] = subject.rgb[c][i];
      fields[f + BACKDROP + c] = backdrop.rgb[c][i];
    }
    fields[f + OFFSET] = offsets[i];
    fields[f + CLEAN] = subject.known[i] * backdrop.known[i] * (1 - smoothstep(0.9, 0.995, near[i]));
  }

  const v = new Float32Array(FIELDS);

  /** Cuts out some full-size rows in place, starting at `top` and `left`. */
  return (rows: ImageData, top: number, left = 0) => {
    const { data } = rows;
    for (let y = 0; y < rows.height; y++) {
      const gy = clamp(((top + y + 0.5) * SIZE) / height - 0.5, 0, SIZE - 1);
      const y0 = Math.floor(gy);
      const y1 = Math.min(SIZE - 1, y0 + 1);
      for (let x = 0; x < rows.width; x++) {
        const i = (y * rows.width + x) * 4;
        const gx = clamp(((left + x + 0.5) * SIZE) / width - 0.5, 0, SIZE - 1);
        const x0 = Math.floor(gx);
        const x1 = Math.min(SIZE - 1, x0 + 1);
        const a = y0 * SIZE + x0;
        const b = y0 * SIZE + x1;
        const c = y1 * SIZE + x0;
        const d = y1 * SIZE + x1;
        const lowest = Math.min(zone[a], zone[b], zone[c], zone[d]);
        if (lowest < 2) {
          if (lowest === 0) data[i + 3] = 0;
          continue;
        }
        const fx = gx - x0;
        const fy = gy - y0;
        for (let k = 0; k < FIELDS; k++) {
          v[k] =
            (fields[a * FIELDS + k] * (1 - fx) + fields[b * FIELDS + k] * fx) * (1 - fy) +
            (fields[c * FIELDS + k] * (1 - fx) + fields[d * FIELDS + k] * fx) * fy;
        }

        const red = data[i] / 255;
        const green = data[i + 1] / 255;
        const blue = data[i + 2] / 255;
        const level = v[SLOPE] * red + v[SLOPE + 1] * green + v[SLOPE + 2] * blue + v[OFFSET];
        let alpha = clamp((level - EDGE) * SHARPNESS + 0.5);

        // How far is this pixel's colour from the subject towards the background?
        const dr = v[BACKDROP] - v[SUBJECT];
        const dg = v[BACKDROP + 1] - v[SUBJECT + 1];
        const db = v[BACKDROP + 2] - v[SUBJECT + 2];
        const distance = dr * dr + dg * dg + db * db;
        // If the two colours are alike, colour says nothing, so trust the mask.
        const trust = v[CLEAN] * smoothstep(0.01, 0.06, distance);
        if (trust > 0) {
          const share = clamp(
            ((red - v[SUBJECT]) * dr + (green - v[SUBJECT + 1]) * dg + (blue - v[SUBJECT + 2]) * db) / distance,
          );
          alpha *= 1 - trust * smoothstep(0.5, 0.85, share);
          const remove = trust * share * 255;
          data[i] -= remove * dr;
          data[i + 1] -= remove * dg;
          data[i + 2] -= remove * db;
        }
        data[i + 3] *= alpha;
      }
    }
  };
}

/** Small pictures are enlarged by this much, so their cut edges can be smooth. */
export function enlargement(width: number, height: number): number {
  const longest = Math.max(width, height);
  return longest >= 1600 ? 1 : Math.min(4, 2048 / longest);
}

/**
 * Smooths the outline. Following a picture pixel by pixel leaves steps and
 * stray dots, so this averages the outline, then tightens it to a clean edge
 * about two pixels wide.
 */
export function smoothOutline({ data, width, height }: ImageData, scale: number) {
  const radius = Math.max(1, Math.round(1.3 * scale));
  const span = radius * 2 + 1;
  let from = new Uint8ClampedArray(width * height);
  let to = new Uint8ClampedArray(width * height);
  for (let i = 0; i < from.length; i++) from[i] = data[i * 4 + 3];
  const sums = new Int32Array(width);
  for (let pass = 0; pass < 2; pass++) {
    for (let start = 0; start < from.length; start += width) {
      const at = (x: number) => from[start + Math.min(width - 1, Math.max(0, x))];
      let sum = 0;
      for (let x = -radius; x <= radius; x++) sum += at(x);
      for (let x = 0; x < width; x++) {
        to[start + x] = sum / span;
        sum += at(x + radius + 1) - at(x - radius);
      }
    }
    [from, to] = [to, from];
    const addRow = (row: number, sign: number) => {
      const start = Math.min(height - 1, Math.max(0, row)) * width;
      for (let x = 0; x < width; x++) sums[x] += sign * from[start + x];
    };
    sums.fill(0);
    for (let y = -radius; y <= radius; y++) addRow(y, 1);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) to[y * width + x] = sums[x] / span;
      addRow(y + radius + 1, 1);
      addRow(y - radius, -1);
    }
    [from, to] = [to, from];
  }
  const gain = Math.max(1.5, radius);
  for (let i = 0; i < from.length; i++) data[i * 4 + 3] = (from[i] - 127.5) * gain + 127.5;
}
