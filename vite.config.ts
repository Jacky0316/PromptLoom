import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function injectProductionCsp(): Plugin {
  return {
    name: 'promptloom-production-csp',
    apply: 'build',
    transformIndexHtml() {
      return [
        {
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content:
              "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://api.github.com; object-src 'none'; base-uri 'self';"
          },
          injectTo: 'head-prepend'
        }
      ];
    }
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), injectProductionCsp()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'cm-core': ['@codemirror/state', '@codemirror/view', '@codemirror/autocomplete'],
          'cm-merge': ['@codemirror/merge'],
          'vendor-data': ['dexie', 'dexie-react-hooks', 'zod', 'zustand'],
          'vendor-github': ['@octokit/core']
        }
      }
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts']
  }
});
