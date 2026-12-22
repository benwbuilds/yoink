import { SIZE } from './refine';
import { FriendlyError } from './image';
import type { Area, Patch, Prepare, Start } from './touchup.worker';

export type Mode = 'restore' | 'erase';
interface Stroke {
  mode: Mode;
  size: number;
  points: [number, number][];
}
interface Change extends Area {
  pixels: ImageBitmap;
}

const context = (canvas: HTMLCanvasElement | OffscreenCanvas) =>
  canvas.getContext('2d') as CanvasRenderingContext2D;

/**
 * Touches up a cutout. In smart mode a stroke is a rough highlight, and the
 * change follows the boundary found there. Otherwise it changes exactly what
 * was painted.
 */
export class Brush {
  mode: Mode = 'erase';
  smart = true;
  /** Diameter in pixels on screen. */
  size = 48;
  private history: (Stroke | Change)[] = [];
  private base?: ImageBitmap;
  private original?: ImageBitmap;
  private enlarged = 1;
  private pattern?: CanvasPattern;
  private active?: Stroke;
  private busy = false;
  private worker?: Worker;
  private ready?: Promise<unknown>;
  private ctx: CanvasRenderingContext2D;
  private overlay: CanvasRenderingContext2D;

  constructor(
    private canvas: HTMLCanvasElement,
    private highlight: HTMLCanvasElement,
    private on: { change(): void; thinking(busy: boolean): void; nothing(): void; error(error: unknown): void },
  ) {
    this.ctx = context(canvas);
    highlight.width = highlight.height = SIZE;
    this.overlay = context(highlight);
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !this.pattern || this.busy || this.active) return;
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      this.active = { mode: this.mode, size: this.size * this.scale(), points: [this.point(event)] };
      this.draw(this.active, 0);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!this.active) return;
      const from = this.active.points.length - 1;
      const events = event.getCoalescedEvents?.() ?? [];
      for (const e of events.length ? events : [event]) this.active.points.push(this.point(e));
      this.draw(this.active, from);
    });
    const end = () => {
      const stroke = this.active;
      this.active = undefined;
      if (!stroke) return;
      if (this.smart) return void this.think(stroke.mode);
      this.history.push(stroke);
      this.on.change();
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
  }

  get edited() {
    return this.history.length > 0;
  }

  async load(original: Blob, cutout: Blob) {
    this.clear();
    const [full, base] = await Promise.all([createImageBitmap(original), createImageBitmap(cutout)]);
    const { width, height } = base;
    this.canvas.width = width;
    this.canvas.height = height;
    this.enlarged = width / full.width;
    this.original = full;
    if (this.enlarged > 1) {
      // Match the cutout's size, so that one can be painted onto the other.
      const larger = new OffscreenCanvas(width, height);
      const ctx = context(larger);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(full, 0, 0, width, height);
      full.close();
      this.original = larger.transferToImageBitmap();
    }
    this.pattern = this.ctx.createPattern(this.original, 'no-repeat')!;
    this.base = base;
    this.ctx.drawImage(base, 0, 0);
    // Strokes use full-size coordinates, whatever the overlay's own shape.
    this.overlay.setTransform(SIZE / base.width, 0, 0, SIZE / base.height, 0, 0);
  }

  /** Studies the picture ahead of the first highlight, so that is quicker. */
  prepare() {
    const { original } = this;
    if (!original || this.ready) return;
    const scale = SIZE / Math.max(original.width, original.height);
    const width = Math.max(1, Math.round(original.width * scale));
    const height = Math.max(1, Math.round(original.height * scale));
    this.ready = this.ask({ type: 'prepare', fitted: this.shrink(original, '#fff', width, height), width, height });
    // A failure is reported when a highlight needs the result.
    this.ready.catch(() => {});
  }

  private ask<T>(message: Prepare | Start | Patch): Promise<T> {
    const worker = (this.worker ??= new Worker(new URL('./touchup.worker.ts', import.meta.url), { type: 'module' }));
    return new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data.result));
      worker.onerror = (event) => reject(new Error(event.message || 'Touch-up failed'));
      worker.postMessage(message);
    });
  }

  private stopWorker() {
    this.worker?.terminate();
    this.worker = this.ready = undefined;
  }

  clear() {
    this.stopWorker();
    if (this.busy) this.setBusy(false);
    this.base?.close();
    this.original?.close();
    this.base = this.original = this.pattern = this.active = undefined;
    for (const item of this.history) if ('pixels' in item) item.pixels.close();
    this.history = [];
    this.canvas.width = this.canvas.height = 1;
    this.wipe();
  }

  undo() {
    if (!this.base || this.busy) return;
    const last = this.history.pop();
    if (last && 'pixels' in last) last.pixels.close();
    this.ctx.globalCompositeOperation = 'source-over';
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(this.base, 0, 0);
    for (const item of this.history) 'pixels' in item ? this.apply(item) : this.paint(this.ctx, item, 0);
    this.on.change();
  }

  toBlob(): Promise<Blob> {
    return new Promise((resolve, reject) =>
      this.canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Encoding failed'))), 'image/png'),
    );
  }

  private setBusy(busy: boolean) {
    this.busy = busy;
    this.on.thinking(busy);
  }

  private wipe() {
    this.overlay.save();
    this.overlay.resetTransform();
    this.overlay.clearRect(0, 0, SIZE, SIZE);
    this.overlay.restore();
  }

  /** Copies a picture at the size the edge finder works at. */
  private shrink(source: CanvasImageSource, fill?: string, width = SIZE, height = SIZE): ImageData {
    const ctx = context(new OffscreenCanvas(SIZE, SIZE));
    ctx.imageSmoothingQuality = 'high';
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, SIZE, SIZE);
    }
    ctx.drawImage(source, 0, 0, width, height);
    return ctx.getImageData(0, 0, SIZE, SIZE);
  }

  private async think(action: Mode) {
    const { original } = this;
    if (!original) return;
    this.setBusy(true);
    try {
      this.prepare();
      await this.ready;
      const area = await this.ask<Area | undefined>({
        type: 'start',
        action,
        picture: this.shrink(original, '#fff'),
        cutout: this.shrink(this.canvas),
        highlight: this.shrink(this.highlight),
        width: this.canvas.width,
        height: this.canvas.height,
        scale: this.enlarged,
      });
      if (area) {
        const { x, y, width, height } = area;
        const source = context(new OffscreenCanvas(width, height));
        source.drawImage(original, -x, -y);
        const pixels = await this.ask<ImageData>({
          type: 'patch',
          original: source.getImageData(0, 0, width, height),
          current: this.ctx.getImageData(x, y, width, height),
        });
        const change = { ...area, pixels: await createImageBitmap(pixels) };
        this.apply(change);
        this.history.push(change);
        this.on.change();
      }
      if (this.original !== original) return;
      this.wipe();
      this.setBusy(false);
      if (!area) this.on.nothing();
    } catch (error) {
      // Starting over in the meantime also ends up here.
      if (this.original !== original) return;
      console.error(error);
      this.stopWorker();
      this.wipe();
      this.setBusy(false);
      this.on.error(new FriendlyError('The edge finder didn\'t load. Try again, or untick "Find the edges for me" to paint by hand.'));
    }
  }

  private apply({ x, y, width, height, pixels }: Change) {
    this.ctx.globalCompositeOperation = 'source-over';
    this.ctx.clearRect(x, y, width, height);
    this.ctx.drawImage(pixels, x, y);
  }

  private scale() {
    return this.canvas.width / this.canvas.getBoundingClientRect().width;
  }

  private point(event: PointerEvent): [number, number] {
    const box = this.canvas.getBoundingClientRect();
    return [(event.clientX - box.left) * this.scale(), (event.clientY - box.top) * this.scale()];
  }

  private draw(stroke: Stroke, from: number) {
    this.paint(this.smart ? this.overlay : this.ctx, stroke, from);
  }

  private paint(ctx: CanvasRenderingContext2D, { mode, size, points }: Stroke, from: number) {
    const marking = ctx === this.overlay;
    ctx.globalCompositeOperation = !marking && mode === 'erase' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = mode === 'erase' ? '#ff3b6b' : marking ? '#1fd25f' : this.pattern!;
    ctx.lineWidth = size;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(...points[from]);
    // A line to the same place draws a dot.
    ctx.lineTo(...points[from]);
    for (const point of points.slice(from + 1)) ctx.lineTo(...point);
    ctx.stroke();
  }
}
