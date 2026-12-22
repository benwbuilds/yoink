// Serves a tiny stand-in for the real model so tests can run offline.
// It marks red areas as the subject. Averaging over 9 x 9 pixels makes its mask
// blurry, like the real model's.
import { readFileSync } from 'node:fs';

const varint = (n) => {
  const out = [];
  while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); }
  return Buffer.from([...out, n]);
};
const int = (field, n) => Buffer.concat([varint(field << 3), varint(n)]);
const bytes = (field, ...parts) => {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  return Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
};
const ints = (name, list) => bytes(5, bytes(1, name), ...list.map((n) => int(8, n)), Buffer.concat([varint(20 << 3), varint(7)]));
const node = (input, output, op, attributes = []) =>
  bytes(1, ...input.map((i) => bytes(1, i)), bytes(2, output), bytes(3, op), bytes(4, op), ...attributes);
// WebGPU needs these spelled out, although they are the defaults.
const conv = [ints('dilations', [1, 1]), ints('kernel_shape', [9, 9]), ints('pads', [4, 4, 4, 4]), ints('strides', [1, 1])];
const value = (field, name, dims) =>
  bytes(field, bytes(1, name), bytes(2, bytes(1, int(1, 1), bytes(2, ...dims.map((d) => bytes(1, int(1, d)))))));

const weights = Buffer.from(new Float32Array(243).map((_, i) => [12, 0, -12][Math.floor(i / 81)] / 81).buffer);
const model = Buffer.concat([
  int(1, 8),
  bytes(7,
    node(['input', 'w'], 'x', 'Conv', conv),
    node(['x'], 'output', 'Sigmoid'),
    bytes(2, 'fake'),
    bytes(5, ...[1, 3, 9, 9].map((d) => int(1, d)), int(2, 1), bytes(8, 'w'), bytes(9, weights)),
    value(11, 'input', [1, 3, 1024, 1024]),
    value(12, 'output', [1, 1, 1024, 1024]),
  ),
  bytes(8, bytes(1, ''), int(2, 13)),
]);

const runtime = (name) => readFileSync(new URL(`../node_modules/onnxruntime-web/dist/${name}`, import.meta.url));
const files = { '/models/isnet_fp16': [model, 'application/octet-stream'] };
for (const kind of ['', '.jsep']) {
  const name = `ort-wasm-simd-threaded${kind}`;
  files[`/onnxruntime-web/${name}.wasm`] = [runtime(`${name}.wasm`), 'application/wasm'];
  files[`/onnxruntime-web/${name}.mjs`] = [runtime(`${name}.mjs`), 'text/javascript'];
}
const manifest = {};
const chunks = {};
Object.entries(files).forEach(([key, [data, mime]], i) => {
  manifest[key] = { size: data.length, mime, chunks: [{ name: `c${i}`, offsets: [0, data.length] }] };
  chunks[`c${i}`] = data;
});

export function serveFakeModel(route) {
  const name = route.request().url().split('/').pop();
  const headers = { 'access-control-allow-origin': '*' };
  if (name === 'resources.json') return route.fulfill({ json: manifest, headers });
  return route.fulfill({ body: chunks[name], contentType: 'application/octet-stream', headers });
}
