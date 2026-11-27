import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: /^@shared\/(.*)$/, replacement: path.resolve(__dirname, '../shared') + '/$1' },
      { find: '@', replacement: path.resolve(__dirname, './src') },
      // Shared platform-agnostic logic, consumed as TypeScript source.
      { find: /^@chintu\/core$/, replacement: path.resolve(__dirname, '../packages/core/src/index.ts') },
      { find: /^@chintu\/core\/(.*)$/, replacement: path.resolve(__dirname, '../packages/core/src') + '/$1' },
    ],
    // packages/core is consumed as source: make sure there is exactly one
    // copy of axios, React Query and React in the bundle.
    dedupe: ['axios', '@tanstack/react-query', 'react', 'react-dom'],
  },
  server: {
    port: 6173,
    strictPort: true,
    // Bind IPv4 too (the default bind can be IPv6-only).
    host: '0.0.0.0',
    // Business sites are served at <slug>.lvh.me:6173 in dev (lvh.me resolves to 127.0.0.1).
    allowedHosts: ['.lvh.me', '.localhost', 'localhost'],
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
});
