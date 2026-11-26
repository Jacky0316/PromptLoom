import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
