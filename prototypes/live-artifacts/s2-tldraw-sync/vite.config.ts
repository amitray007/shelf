import { defineConfig } from 'vite';

const api = `http://localhost:${process.env.S2_API_PORT ?? 5858}`;

export default defineConfig({
  optimizeDeps: { exclude: ['@tldraw/assets'] },
  server: {
    host: 'localhost',
    port: 5757,
    strictPort: true,
    proxy: {
      '/connect': { target: api, ws: true },
      '/uploads': api,
    },
  },
});
