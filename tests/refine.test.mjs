// Run with: node --test tests/refine.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRefiner, fillHoles, SIZE } from '../src/refine.ts';
import { selectArea } from '../src/select.ts';

test('removes the background colour from a soft edge', () => {
  // Grey on the left and white on the right, mixed over 6 pixels.
  const data = new Uint8ClampedArray(SIZE * SIZE * 4).fill(255);
  const mask = new Float32Array(SIZE * SIZE);
  for (let i = 0; i < mask.length; i++) {
    const x = i % SIZE;
    const subject = Math.min(1, Math.max(0, (515 - x) / 6));
    data.fill(255 - 165 * subject, i * 4, i * 4 + 3);
    mask[i] = Math.min(1, Math.max(0, (522 - x) / 14));
  }
  const rows = { data: data.slice(), width: SIZE, height: SIZE };
  createRefiner(mask, data, SIZE, SIZE)(rows, 0);
  const row = 500 * SIZE;
  for (let x = 480; x < 540; x++) {
    const i = (row + x) * 4;
    if (rows.data[i + 3] > 25) assert.ok(rows.data[i] < 115, `pale fringe at ${x}: ${rows.data[i]}`);
  }
  assert.equal(rows.data[(row + 480) * 4 + 3], 255);
  assert.equal(rows.data[(row + 540) * 4 + 3], 0);
});

test('fills uncertain holes but keeps real gaps', () => {
  const mask = new Float32Array(SIZE * SIZE);
  const box = (from, to, value) => {
    for (let y = from; y < to; y++) mask.fill(value, y * SIZE + from, y * SIZE + to);
  };
  box(100, 900, 1);
  box(200, 250, 0.3);
  box(600, 650, 0.02);
  fillHoles(mask);
  assert.equal(mask[220 * SIZE + 220], 1);
  assert.ok(mask[620 * SIZE + 620] < 0.1);
  assert.equal(mask[0], 0);
});

test('a sloppy highlight selects the leftover, not the subject it overlaps', () => {
  // An orange phone above grass. The highlight covers half the grass and some phone.
  const data = new Uint8ClampedArray(SIZE * SIZE * 4).fill(255);
  const highlight = new Uint8Array(SIZE * SIZE);
  const grass = (x, y) => y > 700 + x / 10;
  for (let i = 0; i < highlight.length; i++) {
    const x = i % SIZE;
    const y = Math.floor(i / SIZE);
    const noise = ((x * 7 + y * 13) % 17) - 8;
    const colour = grass(x, y) ? ((x >> 5) % 2 ? [40, 140, 50] : [90, 180, 80]) : [240, 160, 120];
    colour.forEach((v, c) => (data[i * 4 + c] = v + noise));
    highlight[i] = x > 200 && x < 700 && y > 690 && y < 900 ? 1 : 0;
  }
  const area = selectArea(data, highlight, new Uint8Array(SIZE * SIZE).fill(1));
  let wrong = 0;
  for (let i = 0; i < area.length; i++) if (area[i] !== Number(grass(i % SIZE, Math.floor(i / SIZE)))) wrong++;
  assert.ok(wrong / area.length < 0.01, `${((100 * wrong) / area.length).toFixed(1)}% wrong`);
});
