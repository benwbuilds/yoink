import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

// Preview uses the production headers, so the CSP is tested before deploying.
const vercel = JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8'));
const production: Record<string, string> = Object.fromEntries(
  vercel.headers[0].headers.map((h: { key: string; value: string }) => [h.key, h.value]),
);

// The background remover downloads its own WebAssembly runtime alongside its
// model, so the 24 MB copy that bundling it would emit is never used.
const dropUnusedWasm = (): Plugin => ({
  name: 'drop-unused-wasm',
  generateBundle(_, bundle) {
    for (const file of Object.keys(bundle)) if (file.endsWith('.wasm') && file.includes('.jsep')) delete bundle[file];
  },
});

export default defineConfig({
  plugins: [dropUnusedWasm()],
  worker: { format: 'es', plugins: () => [dropUnusedWasm()] },
  build: { target: 'es2022', chunkSizeWarningLimit: 600 },
  optimizeDeps: { include: ['@imgly/background-removal', 'onnxruntime-web/wasm'] },
  server: {
    // Cross-origin isolation enables multi-threaded WebAssembly.
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  preview: { headers: production },
});
