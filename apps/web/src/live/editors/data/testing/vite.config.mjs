import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  publicDir: fileURLToPath(new URL('../../../../../public', import.meta.url)),
  plugins: [react(), tailwindcss()],
  build: { outDir: process.env.SHELF_WEB_ROOT, emptyOutDir: true, manifest: true },
});
