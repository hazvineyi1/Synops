import path from 'path';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, gzipSync, constants } from 'node:zlib';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

import runtimeErrorOverlay from '@replit/vite-plugin-runtime-error-modal';

// Local-dev friendly defaults. Production/Replit always set PORT and BASE_PATH, so
// this changes nothing there -- it just means you don't have to export two env vars in
// every terminal simply to open the UI.
const rawPort = process.env.PORT ?? '5173';
const port = Number(rawPort);
if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// '/' for standalone local dev; '/praxis/' when mounted in the Synops monorepo.
const basePath = process.env.BASE_PATH ?? '/';

// Where the API server is running in dev. The frontend calls same-origin `/api/*`, so
// without this proxy those requests hit Vite's own port and 404 -- the api-server does
// not serve the SPA in dev, and there was no proxy. Set API_PORT if you run it
// somewhere other than 3001.
const apiPort = process.env.API_PORT ?? '3001';

export default defineConfig({
  base: basePath,
  plugins: [
    react(),
    tailwindcss(),
    runtimeErrorOverlay(),
    // Compress versioned static assets once at build time, not per incoming request.
    { name: 'precompress-public-assets', apply: 'build', closeBundle() {
      const assets = path.resolve(import.meta.dirname, 'dist/public/assets');
      for (const file of readdirSync(assets, {withFileTypes:true})) {
        if (!file.isFile() || !/\.(js|css)$/.test(file.name)) continue;
        const full=path.join(assets,file.name), raw=readFileSync(full);
        if(raw.length<1024)continue;
        const br=brotliCompressSync(raw,{params:{[constants.BROTLI_PARAM_QUALITY]:8}});
        const gz=gzipSync(raw,{level:9});
        if(br.length<raw.length)writeFileSync(full+'.br',br);
        if(gz.length<raw.length)writeFileSync(full+'.gz',gz);
      }
    }},
    ...(process.env.NODE_ENV !== 'production' &&
    process.env.REPL_ID !== undefined
      ? [
          await import('@replit/vite-plugin-cartographer').then((m) =>
            m.cartographer({
              root: path.resolve(import.meta.dirname, '..'),
            }),
          ),
          await import('@replit/vite-plugin-dev-banner').then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@assets': path.resolve(
        import.meta.dirname,
        '..',
        '..',
        'attached_assets',
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/public'),
    emptyOutDir: true,
  },
  server: {
    port,
    strictPort: true,
    host: '0.0.0.0',
    allowedHosts: true,
    fs: {
      strict: true,
    },
    proxy: {
      '/api': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: true,
      },
    },
  },
  preview: {
    port,
    host: '0.0.0.0',
    allowedHosts: true,
  },
});
