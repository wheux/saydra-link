import preact from '@preact/preset-vite'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: { externalizeDeps: true }
  },
  preload: {
    build: {
      externalizeDeps: true,
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts'), study: resolve('src/preload/study.ts') },
        // CJS preload keeps the renderer sandbox on
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    // Bind IPv4 explicitly: on Windows, Vite's default `localhost` listens only on
    // IPv6 `::1`, while Electron resolves `localhost` to `127.0.0.1` -> ERR_CONNECTION_REFUSED.
    server: { host: '127.0.0.1' },
    plugins: [preact()],
    build: {
      rollupOptions: {
        input: {
          'floating-bar': resolve('src/renderer/floating-bar.html'),
          study: resolve('src/renderer/study.html'),
          hub: resolve('src/renderer/hub.html'),
          'answer-card': resolve('src/renderer/answer-card.html')
        }
      }
    }
  }
})
