import React from 'react'
import ReactDOM from 'react-dom/client'
import '@/styles/global.css'
import { ThemeProvider } from '@/components/theme-provider.tsx'
import { MicPermissionPage } from './MicPermissionPage'

const $root = document.getElementById('root')

if ($root) {
  ReactDOM.createRoot($root).render(
    <React.StrictMode>
      <ThemeProvider>
        <MicPermissionPage />
      </ThemeProvider>
    </React.StrictMode>,
  )
}
