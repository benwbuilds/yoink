import { removeBackground } from '@imgly/background-removal';
import { createRefiner, fillHoles, merge, SIZE } from './refine';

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

async function cutOut(file: Blob, device: Device) {
  const source = await createImageBitmap(file);
  const { width, height } = source;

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
  full.ctx.drawImage(source, 0, 0);
  source.close();
  const refine = createRefiner(mask, pixels.data, width, height);
  // Working in strips keeps memory use low for large photos.
  for (let top = 0; top < height; top += 256) {
    const rows = full.ctx.getImageData(0, top, width, Math.min(256, height - top));
    refine(rows, top);
    full.ctx.putImageData(rows, 0, top);
  }
  return { cutout: await full.canvas.convertToBlob({ type: 'image/png' }), empty };
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    post({ type: 'done', ...(await cutOut(data.file, data.device)) });
  } catch (error) {
    post({ type: 'error', message: String(error) });
  }
};
