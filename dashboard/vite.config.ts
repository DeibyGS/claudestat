import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      maxParallelFileOps: 2,
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom'],
          'vendor-lucide': ['lucide-react'],
        },
      },
    },
  },
  server: {
    // Dev only: every daemon route the dashboard calls. Keys match by prefix,
    // so '/session' covers /session/:id. Anything missing here gets index.html back.
    proxy: Object.fromEntries(
      [
        '/api', '/stream', '/session', '/prompts', '/projects', '/history', '/quota',
        '/config', '/system-config', '/tool-status', '/claude-stats', '/cost-projection',
      ].map(route => [route, 'http://localhost:7337']),
    ),
  }
})
