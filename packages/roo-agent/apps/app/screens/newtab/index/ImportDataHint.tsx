import { ArrowRight, Download, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useState } from 'react'
import { importHintDismissedAtStorage } from '@/lib/onboarding/onboardingStorage'
import { importHintBrowsers } from '@/lib/platform'

// Roo's import page: Chrome via the built-in importer, other browsers via Roo.
const importSettingsPath = '/app.html#/settings/import'

/** Home strip offering to bring data over from another browser. */
export const ImportDataHint = () => {
  const [dismissed, setDismissed] = useState(false)

  // Dismissing snoozes the strip; useShowImportHint brings it back later.
  const handleDismiss = async () => {
    setDismissed(true)
    await importHintDismissedAtStorage.setValue(Date.now())
  }

  const handleImport = () => {
    chrome.tabs.create({ url: chrome.runtime.getURL(importSettingsPath) })
    void handleDismiss()
  }

  return (
    <AnimatePresence>
      {!dismissed && (
        <motion.div
          className="roo-glass group flex items-center gap-3 rounded-[18px] px-[18px] py-3 text-[13.5px] text-foreground/85"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ type: 'spring', damping: 25, stiffness: 300 }}
        >
          <Download aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            Bring bookmarks and passwords from {importHintBrowsers()}
          </span>
          <button
            type="button"
            onClick={handleImport}
            className="inline-flex shrink-0 items-center gap-1 font-semibold text-[#3466f6] hover:underline dark:text-[#6f95ff]"
          >
            Choose a browser
            <ArrowRight className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void handleDismiss()}
            aria-label="Dismiss"
            className="shrink-0 rounded-full p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
          >
            <X className="size-3.5" />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
