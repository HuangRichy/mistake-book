import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // heic-to 自身已提供自包含的 ESM 产物及内联 Worker/libheif WASM，排除预构建避免 dev 重复转译
    exclude: ['heic-to'],
  },
  server: {
    host: true,
  },
});
