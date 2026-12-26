import React from 'react'
import ReactDOM from 'react-dom/client'
import '@/styles/global.css'
import { ThemeProvider } from '@/components/theme-provider.tsx'
import { Toaster } from '@/components/ui/sonner'
import { installAppKey } from '@/lib/browser/appKey'
import { QueryProvider } from '@/lib/query/QueryProvider'
import { DatabaseNoticeToast } from '@/modules/database-notice/DatabaseNoticeToast'
import { App } from './App'

installAppKey()

const $root = document.getElementById('root')

if ($root) {
  ReactDOM.createRoot($root).render(
    <React.StrictMode>
      <QueryProvider>
        <ThemeProvider>
          <App />
          <Toaster />
          <DatabaseNoticeToast />
        </ThemeProvider>
      </QueryProvider>
    </React.StrictMode>,
  )
}
