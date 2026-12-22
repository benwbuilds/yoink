// Run with: node --test tests/refine.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRefiner, fillHoles, SIZE } from '../src/refine.ts';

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
