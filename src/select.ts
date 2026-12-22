import { blur, COUNT, createGuide, guidedFilter, SIZE, splitChannels } from './refine.ts';

const BINS = 20;

/** Counts colours in a coarse 3D grid, then softens it so near matches count. */
function histogram(bins: Uint16Array, weight: (i: number) => number): Float32Array {
  let grid = new Float32Array(BINS ** 3);
  let total = 0;
  for (let i = 0; i < COUNT; i++) {
    const w = weight(i);
    grid[bins[i]] += w;
    total += w;
  }
  for (const step of [1, BINS, BINS * BINS]) {
    const next = new Float32Array(grid.length);
    for (let i = 0; i < grid.length; i++) {
      const place = Math.floor(i / step) % BINS;
      next[i] =
        grid[i] * 0.5 + (place > 0 ? grid[i - step] * 0.25 : 0) + (place < BINS - 1 ? grid[i + step] * 0.25 : 0);
    }
    grid = next;
  }
  return grid.map((v) => v / Math.max(total, 1));
}

/**
 * Turns a rough highlight into a selection that stops at real boundaries.
 *
 * It learns which colours are typical of the highlight but not of the rest,
 * tidies the result along the picture's edges, and repeats. The selection may
 * grow past the highlight, but only through matching, connected colours.
 */
export function selectArea(small: Uint8ClampedArray, highlight: Uint8Array, candidate: Uint8Array): Uint8Array {
  const bins = new Uint16Array(COUNT);
  for (let i = 0; i < COUNT; i++) {
    const at = (c: number) => Math.min(BINS - 1, Math.floor((small[i * 4 + c] * BINS) / 256));
    bins[i] = at(0) + at(1) * BINS + at(2) * BINS * BINS;
  }
  const rgb = splitChannels(small);
  const guide = createGuide(rgb, 5);
  const chance = new Float32Array(COUNT);
  let chosen: Uint8Array = highlight.map((v, i) => v & candidate[i]);

  for (let round = 0; round < 3; round++) {
    const inside = histogram(bins, (i) => chosen[i]);
    const others = histogram(bins, (i) => candidate[i] & (chosen[i] ^ 1));
    for (let i = 0; i < COUNT; i++) {
      if (!candidate[i]) {
        chance[i] = 0;
        continue;
      }
      const evidence = Math.log((inside[bins[i]] + 1e-5) / (others[bins[i]] + 1e-5));
      chance[i] = 1 / (1 + Math.exp(-(evidence + (highlight[i] ? 0.3 : -0.3))));
    }
    const { slopes, offsets } = guidedFilter(guide, chance, 1e-3);
    const next = new Uint8Array(COUNT);
    for (let i = 0; i < COUNT; i++) {
      const value =
        slopes[0][i] * rgb[0][i] + slopes[1][i] * rgb[1][i] + slopes[2][i] * rgb[2][i] + offsets[i];
      next[i] = candidate[i] && value > (highlight[i] ? 0.5 : 0.55) ? 1 : 0;
    }
    chosen = connected(next, highlight);
  }

  // If the colours gave no answer, do exactly what was highlighted.
  let found = 0;
  let asked = 0;
  for (let i = 0; i < COUNT; i++) {
    found += chosen[i] & highlight[i];
    asked += highlight[i] & candidate[i];
  }
  if (found < asked * 0.03) return highlight.map((v, i) => v & candidate[i]);
  return tidy(chosen, candidate);
}

/** Keeps only the parts that touch the highlight. */
function connected(area: Uint8Array, highlight: Uint8Array): Uint8Array {
  const kept = new Uint8Array(COUNT);
  const stack = new Int32Array(COUNT);
  let size = 0;
  const add = (i: number) => {
    if (area[i] && !kept[i]) {
      kept[i] = 1;
      stack[size++] = i;
    }
  };
  for (let i = 0; i < COUNT; i++) if (highlight[i]) add(i);
  while (size > 0) {
    const i = stack[--size];
    const x = i % SIZE;
    if (x > 0) add(i - 1);
    if (x < SIZE - 1) add(i + 1);
    if (i >= SIZE) add(i - SIZE);
    if (i < COUNT - SIZE) add(i + SIZE);
  }
  return kept;
}

/** Fills specks and removes stray dots. */
function tidy(area: Uint8Array, candidate: Uint8Array): Uint8Array {
  const smooth = blur(Float32Array.from(area), 3);
  const possible = blur(Float32Array.from(candidate), 3);
  return area.map((_, i) => (candidate[i] && smooth[i] > possible[i] * 0.5 ? 1 : 0));
}
