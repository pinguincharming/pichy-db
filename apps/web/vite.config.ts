import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// The dev server (pnpm dev) runs the API on :7800 with a fixed token.
const api = process.env.API_URL ?? 'http://127.0.0.1:7800'

// In dev the page comes from Vite, so put the dev token in it. A build has no
// token: the page signs in with the code in the link that opened it.
const devToken = (): Plugin => ({
  name: 'pichy-db-dev-token',
  apply: 'serve',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: {
        name: 'pichy-db-token',
        content: process.env.PICHY_DB_TOKEN ?? process.env.ALTIVOLA_DB_TOKEN ?? 'dev-token',
      },
    },
  ],
})

export default defineConfig({
  envDir: '../..',
  plugins: [react(), tailwindcss(), devToken()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: { chunkSizeWarningLimit: 1500 },
  server: {
    proxy: { '/api': api, '/rpc': api, '/files': api },
  },
})
