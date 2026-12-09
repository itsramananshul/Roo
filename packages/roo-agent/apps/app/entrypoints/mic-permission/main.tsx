import React from 'react'
import ReactDOM from 'react-dom/client'
import '@/styles/global.css'
import { MicPermissionPage } from './MicPermissionPage'

const $root = document.getElementById('root')

if ($root) {
  ReactDOM.createRoot($root).render(
    <React.StrictMode>
      <MicPermissionPage />
    </React.StrictMode>,
  )
}
