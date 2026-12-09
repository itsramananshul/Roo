import React from 'react'
import ReactDOM from 'react-dom/client'
import '@/styles/global.css'
import { sentryRootErrorHandler } from '@/lib/sentry/sentryRootErrorHandler'
import { MicPermissionPage } from './MicPermissionPage'

const $root = document.getElementById('root')

if ($root) {
  ReactDOM.createRoot($root, sentryRootErrorHandler).render(
    <React.StrictMode>
      <MicPermissionPage />
    </React.StrictMode>,
  )
}
