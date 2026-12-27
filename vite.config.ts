import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

import type { Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8'),
) as { version?: string };

/**
 * 构建期体积门禁：
 * - 校验 dist/ 中仅保留单份必需的 onnxruntime-web 单线程 WASM 运行时（绝不打入多套 JSEP/WebGPU/Asyncify WASM）；
 * - 校验 dist/ 中绝不包含任何 .onnx 模型权重文件。
 */
function assertSingleOrtWasmPlugin(): Plugin {
  return {
    name: 'assert-single-ort-wasm',
    writeBundle(options) {
      const outDir = options.dir
        ? path.resolve(options.dir)
        : path.resolve(__dirname, 'dist');
      const wasmFiles: string[] = [];
      const onnxFiles: string[] = [];
      const walk = (dir: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.name.endsWith('.wasm')) {
            wasmFiles.push(path.relative(outDir, full));
          } else if (entry.name.endsWith('.onnx')) {
            onnxFiles.push(path.relative(outDir, full));
          }
        }
      };
      walk(outDir);
      if (onnxFiles.length > 0) {
        throw new Error(
          `[assert-single-ort-wasm] 禁止将 .onnx 模型权重打入构建产物：${onnxFiles.join(', ')}`,
        );
      }
      if (wasmFiles.length > 1) {
        throw new Error(
          `[assert-single-ort-wasm] dist/ 中出现多份 .wasm 运行时（期望仅 1 份）：${wasmFiles.join(', ')}`,
        );
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), assertSingleOrtWasmPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? '0.0.0'),
  },
  optimizeDeps: {
    // heic-to 与 onnxruntime-web 均自带预构建 ESM/WASM 产物，排除预构建避免重复转译与多份 WASM 泄漏
    exclude: ['heic-to', 'onnxruntime-web'],
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2020',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('commonjsHelpers')) {
            return 'vendor-katex';
          }
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/katex/') || id.includes('\\katex\\')) {
            return 'vendor-katex';
          }
          if (id.includes('/jszip/') || id.includes('\\jszip\\')) {
            return 'vendor-jszip';
          }
          if (id.includes('/@supabase/') || id.includes('\\@supabase\\')) {
            return 'vendor-supabase';
          }
          if (id.includes('/smiles-drawer/') || id.includes('\\smiles-drawer\\')) {
            return 'vendor-smiles';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: true,
  },
});
