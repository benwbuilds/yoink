export type Mode = 'restore' | 'erase';
interface Stroke {
  mode: Mode;
  size: number;
  points: [number, number][];
}

/** Touches up a cutout by painting the original back in or rubbing parts out. */
export class Brush {
  mode: Mode = 'restore';
  /** Diameter in pixels on screen. */
  size = 36;
  private strokes: Stroke[] = [];
  private base?: ImageBitmap;
  private original?: CanvasPattern;
  private active?: Stroke;
  private ctx: CanvasRenderingContext2D;

  constructor(
    private canvas: HTMLCanvasElement,
    private onChange: () => void,
  ) {
    this.ctx = canvas.getContext('2d')!;
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !this.original) return;
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      this.active = { mode: this.mode, size: this.size * this.scale(), points: [this.point(event)] };
      this.strokes.push(this.active);
      this.paint(this.active, 0);
      this.onChange();
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!this.active) return;
      const from = this.active.points.length - 1;
      const events = event.getCoalescedEvents?.() ?? [];
      for (const e of events.length ? events : [event]) this.active.points.push(this.point(e));
      this.paint(this.active, from);
    });
    const end = () => (this.active = undefined);
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
  }

  get edited() {
    return this.strokes.length > 0;
  }

  async load(original: Blob, cutout: Blob) {
    this.clear();
    const [full, base] = await Promise.all([createImageBitmap(original), createImageBitmap(cutout)]);
    this.canvas.width = base.width;
    this.canvas.height = base.height;
    this.original = this.ctx.createPattern(full, 'no-repeat')!;
    full.close();
    this.base = base;
    this.ctx.drawImage(base, 0, 0);
  }

  clear() {
    this.base?.close();
    this.base = this.original = this.active = undefined;
    this.strokes = [];
    this.canvas.width = this.canvas.height = 1;
  }

  undo() {
    if (!this.base) return;
    this.strokes.pop();
    this.ctx.globalCompositeOperation = 'source-over';
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(this.base, 0, 0);
    for (const stroke of this.strokes) this.paint(stroke, 0);
    this.onChange();
  }

  toBlob(): Promise<Blob> {
    return new Promise((resolve, reject) =>
      this.canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Encoding failed'))), 'image/png'),
    );
  }

  private scale() {
    return this.canvas.width / this.canvas.getBoundingClientRect().width;
  }

  private point(event: PointerEvent): [number, number] {
    const box = this.canvas.getBoundingClientRect();
    return [(event.clientX - box.left) * this.scale(), (event.clientY - box.top) * this.scale()];
  }

  private paint({ mode, size, points }: Stroke, from: number) {
    const { ctx } = this;
    ctx.globalCompositeOperation = mode === 'erase' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = mode === 'erase' ? '#000' : this.original!;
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
