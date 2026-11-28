import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

export default defineConfig({
    plugins: [react()],
    resolve: {
        alias: {
            '@': resolve(__dirname, '../src')
        }
    },
    root: __dirname,
    server: {
        host: '127.0.0.1',
        port: 4179,
        strictPort: true,
        hmr: false,
        fs: {
            allow: [resolve(__dirname, '../../..')]
        }
    }
})
