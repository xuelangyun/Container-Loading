import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (!norm.includes('node_modules')) return;
          if (norm.includes('node_modules/three/')) return 'vendor-three';
          if (
            norm.includes('node_modules/jspdf/') ||
            norm.includes('node_modules/html2canvas/') ||
            norm.includes('node_modules/dompurify/') ||
            norm.includes('node_modules/fflate/')
          ) {
            return 'vendor-pdf';
          }
          if (norm.includes('node_modules/xlsx/')) return 'vendor-xlsx';
          if (norm.includes('node_modules/lucide-react/')) return 'vendor-icons';
          if (
            norm.includes('node_modules/react/') ||
            norm.includes('node_modules/react-dom/') ||
            norm.includes('node_modules/zustand/')
          ) {
            return 'vendor-react';
          }
        },
      },
    },
  },
});
