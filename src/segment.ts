import * as ort from 'onnxruntime-web/wasm';
import { blur, COUNT, createGuide, guidedFilter, SIZE, splitChannels } from './refine.ts';

/** SlimSAM returns masks of 256 × 256, covering its padded 1024 × 1024 input. */
const GRID = 256;
const CELLS = GRID * GRID;
const POINTS = 12;

const MEAN = [0.485, 0.456, 0.406];
const DEVIATION = [0.229, 0.224, 0.225];

export interface Models {
  encoder: ort.InferenceSession;
  decoder: ort.InferenceSession;
}
/** A picture that is ready to be asked about. */
export interface Scene {
  embeddings: ort.InferenceSession.OnnxValueMapType;
  /** The picture's size inside the padded input. */
  width: number;
  height: number;
}

export async function loadModels(load: (name: string) => Promise<Uint8Array>): Promise<Models> {
  const options: ort.InferenceSession.SessionOptions = { executionProviders: ['wasm'], logSeverityLevel: 3 };
  const [encoder, decoder] = await Promise.all([load('encoder'), load('decoder')]);
  return {
    encoder: await ort.InferenceSession.create(encoder, options),
    decoder: await ort.InferenceSession.create(decoder, options),
  };
}

/** Studies the whole picture once. After that, each highlight is quick. */
export async function readScene({ encoder }: Models, fitted: Uint8ClampedArray, width: number, height: number): Promise<Scene> {
  const input = new Float32Array(COUNT * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * SIZE + x;
      for (let c = 0; c < 3; c++) input[c * COUNT + i] = (fitted[i * 4 + c] / 255 - MEAN[c]) / DEVIATION[c];
    }
  }
  const embeddings = await encoder.run({ pixel_values: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
  return { embeddings, width, height };
}

/** Picks points spread evenly over an area, each as far as possible from the rest. */
function spreadPoints(area: number[]): number[] {
  const points = [area[area.length >> 1]];
  const distance = new Float32Array(area.length).fill(Infinity);
  while (points.length < Math.min(POINTS, area.length)) {
    const last = points[points.length - 1];
    let furthest = 0;
    area.forEach((cell, n) => {
      const dx = (cell % GRID) - (last % GRID);
      const dy = (cell >> 8) - (last >> 8);
      distance[n] = Math.min(distance[n], dx * dx + dy * dy);
      if (distance[n] > distance[furthest]) furthest = n;
    });
    points.push(area[furthest]);
  }
  return points;
}

interface Found {
  mask: Float32Array;
  inside: Uint8Array;
  size: number;
  score: number;
}

/**
 * Finds what a rough highlight was meant to cover, as a 1024 × 1024 selection.
 *
 * The model names the object under each point of the highlight. Objects that
 * are mostly covered are selected whole, and ones that were only brushed are
 * left alone. Returns undefined if nothing fits.
 */
export async function selectObjects(
  { decoder }: Models,
  scene: Scene,
  picture: Uint8ClampedArray,
  highlight: Uint8Array,
  candidate: Uint8Array,
  kept: number,
): Promise<Uint8Array | undefined> {
  // Move from the 1024 × 1024 working size to the model's grid.
  const marked = new Uint8Array(CELLS);
  const possible = new Uint8Array(CELLS);
  const area: number[] = [];
  const columns = (scene.width * GRID) / SIZE;
  const rows = (scene.height * GRID) / SIZE;
  for (let y = 0; y < Math.floor(rows); y++) {
    for (let x = 0; x < Math.floor(columns); x++) {
      const from = Math.floor(((y + 0.5) / rows) * SIZE) * SIZE + Math.floor(((x + 0.5) / columns) * SIZE);
      const cell = y * GRID + x;
      possible[cell] = candidate[from];
      marked[cell] = highlight[from] & candidate[from];
      if (marked[cell]) area.push(cell);
    }
  }
  if (area.length === 0) return undefined;

  const points = spreadPoints(area);
  const coordinates = points.flatMap((cell) => [(cell % GRID) * 4 + 2, (cell >> 8) * 4 + 2]);
  const { pred_masks, iou_scores } = await decoder.run({
    input_points: new ort.Tensor('float32', Float32Array.from(coordinates), [1, points.length, 1, 2]),
    input_labels: new ort.Tensor('int64', new BigInt64Array(points.length).fill(1n), [1, points.length, 1]),
    ...scene.embeddings,
  });
  const masks = pred_masks.data as Float32Array;
  const quality = iou_scores.data as Float32Array;

  const limit = 0.28 * kept * ((columns * rows) / COUNT);
  const covered: Found[] = [];
  const swiped: Found[] = [];
  for (let n = 0; n < points.length * 3; n++) {
    if (quality[n] < 0.8) continue;
    const mask = masks.subarray(n * CELLS, (n + 1) * CELLS);
    const inside = new Uint8Array(CELLS);
    let size = 0;
    let hit = 0;
    for (let i = 0; i < CELLS; i++) {
      if (!possible[i] || mask[i] <= 0) continue;
      inside[i] = 1;
      size++;
      hit += marked[i];
    }
    if (size < 4) continue;
    const coverage = hit / size;
    const share = hit / area.length;
    const item = { mask, inside, size, score: quality[n] + 0.3 * coverage + 0.3 * share };
    if (coverage >= 0.3) covered.push(item);
    else if (share > 0.5 && size < limit) swiped.push(item);
  }
  // If nothing was mostly covered, it may be a short swipe inside something
  // bigger. That never applies to a large part of the picture's subject.
  const found = covered.length > 0 ? covered : swiped;
  if (found.length === 0) return undefined;

  // Take the best answer, then any others that are about something else.
  found.sort((a, b) => b.score - a.score);
  const logits = new Float32Array(CELLS).fill(-10);
  const taken = new Uint8Array(CELLS);
  for (const { mask, inside, size } of found) {
    let shared = 0;
    for (let i = 0; i < CELLS; i++) shared += inside[i] & taken[i];
    if (shared > size * 0.3) continue;
    for (let i = 0; i < CELLS; i++) {
      logits[i] = Math.max(logits[i], mask[i]);
      taken[i] |= inside[i];
    }
  }

  // Enlarge the answer, then settle it onto the picture's own edges.
  const soft = new Float32Array(COUNT);
  for (let y = 0; y < SIZE; y++) {
    const v = Math.max(0, ((y + 0.5) / SIZE) * rows - 0.5);
    const y0 = Math.min(GRID - 1, Math.floor(v));
    const y1 = Math.min(Math.ceil(rows) - 1, y0 + 1);
    for (let x = 0; x < SIZE; x++) {
      const u = Math.max(0, ((x + 0.5) / SIZE) * columns - 0.5);
      const x0 = Math.min(GRID - 1, Math.floor(u));
      const x1 = Math.min(Math.ceil(columns) - 1, x0 + 1);
      const at = (row: number) => logits[row * GRID + x0] * (1 - u + x0) + logits[row * GRID + x1] * (u - x0);
      soft[y * SIZE + x] = 1 / (1 + Math.exp(-(at(y0) * (1 - v + y0) + at(y1) * (v - y0))));
    }
  }
  const rgb = splitChannels(picture);
  const { slopes, offsets } = guidedFilter(createGuide(rgb, 6), soft, 1e-3);
  const chosen = new Uint8Array(COUNT);
  for (let i = 0; i < COUNT; i++) {
    const value = slopes[0][i] * rgb[0][i] + slopes[1][i] * rgb[1][i] + slopes[2][i] * rgb[2][i] + offsets[i];
    chosen[i] = candidate[i] && value > 0.5 ? 1 : 0;
  }
  return absorbScraps(chosen, candidate);
}

/** Adds slivers left behind along the selection's edge. */
function absorbScraps(chosen: Uint8Array, candidate: Uint8Array): Uint8Array {
  const close = blur(Float32Array.from(chosen), 6);
  const seen = new Uint8Array(COUNT);
  const stack = new Int32Array(COUNT);
  for (let first = 0; first < COUNT; first++) {
    if (seen[first] || !candidate[first] || chosen[first] || close[first] === 0) continue;
    let size = 0;
    stack[size++] = first;
    seen[first] = 1;
    for (let next = 0; next < size; next++) {
      const i = stack[next];
      const x = i % SIZE;
      for (const n of [x > 0 ? i - 1 : -1, x < SIZE - 1 ? i + 1 : -1, i - SIZE, i + SIZE]) {
        if (n >= 0 && n < COUNT && !seen[n] && candidate[n] && !chosen[n]) {
          seen[n] = 1;
          stack[size++] = n;
        }
      }
    }
    if (size < COUNT * 0.0015) for (let i = 0; i < size; i++) chosen[stack[i]] = 1;
  }
  return chosen;
}
