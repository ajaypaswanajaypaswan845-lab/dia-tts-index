import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    headers: { 'Accept-Ranges': 'bytes' }
  },
  build: {
    target: 'es2022',
    cssMinify: true
  }
});
