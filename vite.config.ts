import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // heic-to 自身已提供自包含的 ESM 产物及内联 Worker/libheif WASM，排除预构建避免 dev 重复转译
    exclude: ['heic-to'],
  },
  build: {
    target: 'es2020',
    rollupOptions: {
      output: {
        manualChunks(id) {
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
          return undefined;
        },
      },
    },
  },
  server: {
    host: true,
  },
});
