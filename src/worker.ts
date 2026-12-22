import { removeBackground } from '@imgly/background-removal';
import { createRefiner, enlargement, fillHoles, merge, SIZE, smoothOutline } from './refine';

export type Device = 'gpu' | 'cpu';
export interface Request {
  file: Blob;
  device: Device;
}
export type Response =
  | { type: 'progress'; key: string; current: number; total: number }
  | { type: 'done'; cutout: Blob; empty: boolean }
  | { type: 'error'; message: string };

const post = (message: Response) => self.postMessage(message);

function context(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas context');
  ctx.imageSmoothingQuality = 'high';
  return { canvas, ctx };
}

/** Runs the model once and returns RGBA pixels whose alpha is the mask. */
async function runModel(pixels: ImageData, device: Device) {
  const output = await removeBackground(
    new Blob([pixels.data], { type: `image/x-rgba8;width=${SIZE};height=${SIZE}` }),
    {
      device,
      model: 'isnet_fp16',
      rescale: false,
      output: { format: 'image/x-rgba8' },
      progress: (key, current, total) => post({ type: 'progress', key, current, total }),
    },
  );
  return new Uint8ClampedArray(await output.arrayBuffer());
}

/** Writes only the middle of a strip, leaving out its margins. */
function putArguments([rows, start, skip, height]: [ImageData, number, number, number], width: number) {
  return [rows, 0, start, 0, skip, width, height] as const;
}

async function cutOut(file: Blob, device: Device) {
  const source = await createImageBitmap(file);
  const scale = enlargement(source.width, source.height);
  const width = Math.round(source.width * scale);
  const height = Math.round(source.height * scale);

  const small = context(SIZE, SIZE);
  small.ctx.fillStyle = '#fff';
  small.ctx.fillRect(0, 0, SIZE, SIZE);
  small.ctx.drawImage(source, 0, 0, SIZE, SIZE);
  const pixels = small.ctx.getImageData(0, 0, SIZE, SIZE);

  const flipped = context(SIZE, SIZE);
  flipped.ctx.scale(-1, 1);
  flipped.ctx.drawImage(small.canvas, -SIZE, 0);
  const mirror = flipped.ctx.getImageData(0, 0, SIZE, SIZE);

  // The model can miss a part one way round and find it the other.
  const mask = merge(await runModel(pixels, device), await runModel(mirror, device));
  fillHoles(mask);
  const empty = !mask.some((value) => value > 0.5);
  post({ type: 'progress', key: 'refine', current: 0, total: 1 });

  const full = context(width, height);
  full.ctx.drawImage(source, 0, 0, width, height);
  source.close();
  const refine = createRefiner(mask, pixels.data, width, height, scale);
  // Strips overlap, so smoothing sees past their ends without needing the
  // whole of a large photo in memory at once.
  const margin = 16;
  const strips: [ImageData, number, number, number][] = [];
  for (let top = 0; top < height; top += 512) {
    const start = Math.max(0, top - margin);
    const end = Math.min(height, top + 512 + margin);
    const rows = full.ctx.getImageData(0, start, width, end - start);
    // The previous strip has to be read by this one before it is replaced.
    if (strips.length > 0) full.ctx.putImageData(...putArguments(strips.pop()!, width));
    refine(rows, start);
    smoothOutline(rows, scale);
    strips.push([rows, start, top - start, Math.min(512, height - top)]);
  }
  full.ctx.putImageData(...putArguments(strips.pop()!, width));
  return { cutout: await full.canvas.convertToBlob({ type: 'image/png' }), empty };
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    post({ type: 'done', ...(await cutOut(data.file, data.device)) });
  } catch (error) {
    post({ type: 'error', message: String(error) });
  }
};
