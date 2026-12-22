import { removeBackground } from '@imgly/background-removal';

export type Device = 'gpu' | 'cpu';
export interface Request {
  file: Blob;
  device: Device;
}
export type Response =
  | { type: 'progress'; key: string; current: number; total: number }
  | { type: 'done'; cutout: Blob; empty: boolean }
  | { type: 'error'; message: string };

/** The model always works on a 1024 × 1024 image. */
const SIZE = 1024;

const post = (message: Response) => self.postMessage(message);

function context(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas context');
  ctx.imageSmoothingQuality = 'high';
  return { canvas, ctx };
}

async function cutOut(file: Blob, device: Device) {
  const source = await createImageBitmap(file);
  const { width, height } = source;

  // Give the library a model-sized image, then apply its mask to the original.
  // This keeps full resolution and any transparency the image already had.
  const small = context(SIZE, SIZE);
  small.ctx.fillStyle = '#fff';
  small.ctx.fillRect(0, 0, SIZE, SIZE);
  small.ctx.drawImage(source, 0, 0, SIZE, SIZE);
  const pixels = small.ctx.getImageData(0, 0, SIZE, SIZE);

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

  const mask = new ImageData(new Uint8ClampedArray(await output.arrayBuffer()), SIZE, SIZE);
  let strongest = 0;
  for (let i = 3; i < mask.data.length; i += 4) strongest = Math.max(strongest, mask.data[i]);
  small.ctx.putImageData(mask, 0, 0);

  const full = context(width, height);
  full.ctx.drawImage(source, 0, 0);
  source.close();
  full.ctx.globalCompositeOperation = 'destination-in';
  full.ctx.drawImage(small.canvas, 0, 0, width, height);
  return { cutout: await full.canvas.convertToBlob({ type: 'image/png' }), empty: strongest < 16 };
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    post({ type: 'done', ...(await cutOut(data.file, data.device)) });
  } catch (error) {
    post({ type: 'error', message: String(error) });
  }
};
