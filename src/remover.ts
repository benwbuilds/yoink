import { FriendlyError } from './image';
import type { Device, Request, Response } from './worker';

export interface Progress {
  text: string;
  percent: number;
}

let worker: Worker | undefined;
let device: Device | undefined;
let abort: ((reason: Error) => void) | undefined;

export class Cancelled extends Error {}

interface Gpu {
  requestAdapter(): Promise<{ features: ReadonlySet<string> } | null>;
}

/** The model uses 16-bit floats, so WebGPU needs the shader-f16 feature. */
async function chooseDevice(): Promise<Device> {
  try {
    const gpu = (navigator as unknown as { gpu?: Gpu }).gpu;
    const adapter = await gpu?.requestAdapter();
    return adapter?.features.has('shader-f16') ? 'gpu' : 'cpu';
  } catch {
    return 'cpu';
  }
}

function reset() {
  worker?.terminate();
  worker = undefined;
}

export function cancel() {
  reset();
  abort?.(new Cancelled());
}

function run(file: Blob, on: Device, report: (p: Progress) => void) {
  worker ??= new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const active = worker;
  const done: Record<string, number> = {};
  let timer: number | undefined;

  return new Promise<{ cutout: Blob; empty: boolean }>((resolve, reject) => {
    abort = reject;
    active.onerror = (event) => reject(new Error(event.message || 'Worker failed'));
    active.onmessage = ({ data }: MessageEvent<Response>) => {
      if (data.type === 'done') return resolve(data);
      if (data.type === 'error') return reject(new Error(data.message));

      if (data.key.startsWith('fetch:')) {
        // The model is about four fifths of the download and the runtime the rest.
        done[data.key.includes('/models/') ? 'model' : data.key] = data.current / data.total;
        const wasm = Object.entries(done).find(([key]) => key.endsWith('.wasm'))?.[1] ?? 0;
        report({ text: 'Downloading the model (first time only)', percent: (done.model ?? 0) * 80 + wasm * 20 });
      } else if (data.key === 'compute:inference') {
        // The model gives no progress of its own, so approach 90% over time.
        const started = performance.now();
        const tick = () => {
          const seconds = (performance.now() - started) / 1000;
          report({ text: 'Finding the subject', percent: 10 + 80 * (1 - Math.exp(-seconds / 6)) });
        };
        tick();
        timer = window.setInterval(tick, 200);
      } else if (data.key === 'compute:mask' || data.key === 'compute:encode') {
        window.clearInterval(timer);
        report({ text: 'Cutting it out', percent: 95 });
      }
    };
    active.postMessage({ file, device: on } satisfies Request);
  }).finally(() => {
    window.clearInterval(timer);
    abort = undefined;
  });
}

export async function remove(file: Blob, report: (p: Progress) => void) {
  report({ text: 'Getting ready', percent: 0 });
  let cancelled = false;
  abort = () => (cancelled = true);
  device ??= await chooseDevice();
  if (cancelled) throw new Cancelled();

  if (device === 'gpu') {
    try {
      const result = await run(file, 'gpu', report);
      if (!result.empty) return { cutout: result.cutout, device };
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      console.warn('WebGPU failed, using the CPU instead.', error);
    }
    // A new worker is needed because the runtime can only start once.
    reset();
    device = 'cpu';
  }

  try {
    const result = await run(file, 'cpu', report);
    if (result.empty) {
      throw new FriendlyError("Yoink couldn't find a clear subject in that image. Please try another.");
    }
    return { cutout: result.cutout, device };
  } catch (error) {
    if (error instanceof Cancelled || error instanceof FriendlyError) throw error;
    reset(); // The library remembers failed downloads, so a retry needs a new worker.
    console.error(error);
    throw new FriendlyError(
      /fetch|resource|network|JSON/i.test(String(error))
        ? "The model files couldn't be downloaded. Check your connection, or whether your network blocks staticimgly.com, then try again."
        : 'Something went wrong while processing that image. A smaller image may work.',
    );
  }
}
