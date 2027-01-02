import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Setiap build diberi nomor versi. Aplikasi yang sudah terbuka lama
// memeriksa /version.json dan menampilkan tombol muat ulang bila ada
// versi baru, supaya perangkat toko tidak mencetak dengan kode lama.
const buildVersion = String(Date.now())

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'emit-version-json',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'version.json',
          source: JSON.stringify({ version: buildVersion }),
        })
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(buildVersion),
  },
})
