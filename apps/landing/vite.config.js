import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { visualizer } from 'rollup-plugin-visualizer';
import { VitePWA } from 'vite-plugin-pwa';
import offlinePage from './build/offlinePage.js';
import criticalCss from './build/criticalCss.js';
import { renderAboveTheFold } from './build/renderShell.js';
import { enforceEntryChunkBudget, splitVendorChunks } from '../../scripts/vite-bundle-budget.mjs';

const MAX_ENTRY_CHUNK_KB = 250;

const alias = {
  '@': path.resolve(__dirname, './src'),
  '@shared': path.resolve(__dirname, '../../packages/shared/src'),
};

function stripMockServiceWorker(outDir = 'dist') {
  return {
    name: 'strip-mock-service-worker',
    apply: 'build',
    closeBundle() {
      const target = path.resolve(__dirname, outDir, 'mockServiceWorker.js');
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, __dirname, '');
  if (
    command === 'build' &&
    mode === 'production' &&
    env.VITE_ENABLE_TRACK_PAGE === 'true' &&
    !env.VITE_API_BASE_URL
  ) {
    throw new Error(
      'Missing VITE_API_BASE_URL for production landing build with VITE_ENABLE_TRACK_PAGE=true.'
    );
  }

  return {
  plugins: [react(), offlinePage(), stripMockServiceWorker(), visualizer({
    filename: path.resolve(__dirname, 'dist/stats.html'),
    title: 'SendAm Landing Bundle Analysis',
    template: 'treemap',
    gzipSize: true,
    brotliSize: true,
    open: false,
  }), enforceEntryChunkBudget({ maxEntryKb: MAX_ENTRY_CHUNK_KB }), criticalCss({
    // Inline the CSS used by the navbar + hero; load the rest of Tailwind async.
    renderMarkup: () => renderAboveTheFold({ root: __dirname, alias, plugins: [react()] }),
  }), VitePWA({
    registerType: 'prompt',
    // Our own worker (src/sw.js): stale-while-revalidate for pages and
    // assets, a branded offline fallback, and an update prompt instead of
    // skipWaiting. The build injects the precache manifest into it.
    strategies: 'injectManifest',
    srcDir: 'src',
    filename: 'sw.js',
    injectManifest: {
      globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
      globIgnores: ['stats.html', 'mockServiceWorker.js'],
      rollupFormat: 'iife',
    },
    includeAssets: ['favicon.svg', 'icons/*.png', 'icons/*.svg'],
    manifest: {
      name: 'SendAm',
      short_name: 'SendAm',
      description: 'Send money like you send a text. WhatsApp-first payments powered by the Stellar network.',
      theme_color: '#0d9488',
      background_color: '#0d9488',
      display: 'standalone',
      orientation: 'portrait-primary',
      start_url: '/',
      scope: '/',
      lang: 'en',
      dir: 'ltr',
      categories: ['finance', 'social'],
      icons: [
        { src: '/icons/icon-72x72.png', sizes: '72x72', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-96x96.png', sizes: '96x96', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-128x128.png', sizes: '128x128', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-144x144.png', sizes: '144x144', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-152x152.png', sizes: '152x152', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: '/icons/icon-384x384.png', sizes: '384x384', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
      screenshots: [
        { src: '/icons/icon-512x512.png', sizes: '512x512', type: 'image/png', form_factor: 'narrow', label: 'SendAm Home Screen' },
        { src: '/icons/icon-512x512.png', sizes: '512x512', type: 'image/png', form_factor: 'wide', label: 'SendAm Desktop View' },
      ],
      shortcuts: [
        {
          name: 'Send Money',
          short_name: 'Send',
          description: 'Send money via WhatsApp',
          url: '/',
          icons: [{ src: '/icons/icon-192x192.png', sizes: '192x192' }],
        },
        {
          name: 'Check Balance',
          short_name: 'Balance',
          description: 'Check your XLM balance',
          url: '/',
          icons: [{ src: '/icons/icon-192x192.png', sizes: '192x192' }],
        },
      ],
    },
    workbox: {
      globPatterns: ['**/*.{js,css,html,ico,png,svg,webp,avif,woff2,woff}'],
      runtimeCaching: [
        {
          urlPattern: /^https:\/\/fonts\./,
          handler: 'CacheFirst',
          options: {
            cacheName: 'sendam-fonts',
            expiration: {
              maxEntries: 10,
              maxAgeSeconds: 365 * 24 * 60 * 60,
            },
          },
        },
        {
          urlPattern: /\.(?:png|jpg|jpeg|gif|svg|webp|avif|ico|css|js|woff|woff2|ttf|eot)$/,
          handler: 'StaleWhileRevalidate',
          options: {
            cacheName: 'sendam-assets',
          },
        },
        {
          urlPattern: /\.(?:json|xml)$/,
          handler: 'NetworkFirst',
          options: {
            cacheName: 'sendam-dynamic',
          },
        },
      ],
      navigateFallback: '/index.html',
      navigateFallbackDenylist: [/\.(?:png|jpg|jpeg|gif|svg|webp|avif|ico|css|js|woff|woff2|ttf|eot|json|xml)$/],
      cleanupOutdatedCaches: true,
      clientsClaim: true,
      skipWaiting: true,
    },
    devOptions: {
      enabled: true,
      type: 'module',
    },
  })],
  build: {
    chunkSizeWarningLimit: MAX_ENTRY_CHUNK_KB,
    rollupOptions: {
      output: {
        manualChunks: splitVendorChunks,
      },
    },
  },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias,
  },
  server: {
    port: 3000,
    headers: {
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'none';",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'geolocation=(), microphone=(), camera=()'
    }
  },
  esbuild: process.env.VITEST ? { jsx: 'automatic' } : undefined,
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.js'],
    css: false,
    exclude: ['**/node_modules/**', '**/e2e/**', '**/dist/**'],
  },
  };
});
