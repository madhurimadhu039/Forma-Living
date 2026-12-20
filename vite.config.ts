import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const REACT_VENDOR_PACKAGES = new Set([
  'react',
  'react-dom',
  'scheduler',
  'react-router',
  'react-router-dom',
  '@remix-run/router',
])

const FIREBASE_VENDOR_PACKAGES = new Set(['firebase', 'idb', 'tslib'])

function getPackageName(moduleId: string): string | null {
  const normalizedId = moduleId.replace(/\\/g, '/')
  const marker = '/node_modules/'
  const idx = normalizedId.lastIndexOf(marker)
  if (idx === -1) return null

  const subPath = normalizedId.slice(idx + marker.length)
  const parts = subPath.split('/')
  if (!parts[0]) return null
  if (parts[0].startsWith('@')) {
    return parts.length > 1 && parts[1] ? `${parts[0]}/${parts[1]}` : null
  }
  return parts[0]
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const pkgName = getPackageName(id)
          if (!pkgName) return undefined
          if (REACT_VENDOR_PACKAGES.has(pkgName)) return 'vendor-react'
          if (pkgName.startsWith('@firebase/') || FIREBASE_VENDOR_PACKAGES.has(pkgName)) {
            return 'vendor-firebase'
          }
          return undefined
        },
      },
    },
  },
})
