import * as ort from 'onnxruntime-web/wasm';
import { blur, COUNT, createRefiner, SIZE, smoothOutline } from './refine.ts';
import { loadModels, readScene, selectObjects, type Models, type Scene } from './segment.ts';

export interface Prepare {
  type: 'prepare';
  /** The picture scaled to fit 1024 × 1024 without changing its shape. */
  fitted: ImageData;
  width: number;
  height: number;
}

export interface Start {
  type: 'start';
  action: 'restore' | 'erase';
  /** The original picture, the current cutout and the highlight, all 1024 × 1024. */
  picture: ImageData;
  cutout: ImageData;
  highlight: ImageData;
  width: number;
  height: number;
  /** How much the cutout was enlarged from the original. */
  scale: number;
}
export interface Patch {
  type: 'patch';
  original: ImageData;
  current: ImageData;
}
export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

ort.env.wasm.wasmPaths = {
  mjs: new URL('../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', import.meta.url).href,
  wasm: new URL('../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', import.meta.url).href,
};

let models: Models | undefined;
let scene: Scene;
let finish: ((patch: Patch) => ImageData) | undefined;

async function load(name: string) {
  const response = await fetch(`/models/slimsam/${name}.onnx`);
  if (!response.ok) throw new Error(`fetch failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function prepare({ fitted, width, height }: Prepare) {
  models ??= await loadModels(load);
  scene = await readScene(models, fitted.data, width, height);
}

async function start({ action, picture, cutout, highlight, width, height, scale }: Start): Promise<Area | undefined> {
  const mask = new Float32Array(COUNT);
  const marked = new Uint8Array(COUNT);
  const candidate = new Uint8Array(COUNT);
  let kept = 0;
  for (let i = 0; i < COUNT; i++) {
    mask[i] = cutout.data[i * 4 + 3] / 255;
    if (mask[i] > 0.5) kept++;
    marked[i] = highlight.data[i * 4 + 3] > 127 ? 1 : 0;
    // Only what is there can be erased, and only what is missing can be restored.
    candidate[i] = (action === 'erase' ? mask[i] > 0.05 : mask[i] < 0.95) ? 1 : 0;
  }
  const area = await selectObjects(models!, scene, picture.data, marked, candidate, kept);
  if (!area) return undefined;
  for (let i = 0; i < COUNT; i++) if (area[i]) mask[i] = action === 'erase' ? 0 : 1;

  // Redraw the area plus a margin, so its new edge is sharpened too.
  const changed = blur(Float32Array.from(area), 8);
  let [left, top, right, bottom] = [SIZE, SIZE, -1, -1];
  for (let i = 0; i < COUNT; i++) {
    if (changed[i] < 0.004) continue;
    const x = i % SIZE;
    const y = (i - x) / SIZE;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (right < 0) return undefined;

  const x = Math.floor((left * width) / SIZE);
  const y = Math.floor((top * height) / SIZE);
  const box = {
    x,
    y,
    width: Math.min(width, Math.ceil(((right + 1) * width) / SIZE)) - x,
    height: Math.min(height, Math.ceil(((bottom + 1) * height) / SIZE)) - y,
  };
  const refine = createRefiner(mask, picture.data, width, height, scale);
  finish = ({ original, current }) => {
    refine(original, y, x);
    smoothOutline(original, scale);
    for (let row = 0; row < box.height; row++) {
      const line = Math.min(SIZE - 1, Math.floor(((y + row + 0.5) * SIZE) / height)) * SIZE;
      for (let column = 0; column < box.width; column++) {
        const point = line + Math.min(SIZE - 1, Math.floor(((x + column + 0.5) * SIZE) / width));
        if (changed[point] < 0.004) continue;
        const i = (row * box.width + column) * 4;
        for (let c = 0; c < 4; c++) current.data[i + c] = original.data[i + c];
      }
    }
    return current;
  };
  return box;
}

self.onmessage = async ({ data }: MessageEvent<Prepare | Start | Patch>) => {
  try {
    let result: unknown;
    if (data.type === 'prepare') await prepare(data);
    else if (data.type === 'start') result = await start(data);
    else result = finish!(data);
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
