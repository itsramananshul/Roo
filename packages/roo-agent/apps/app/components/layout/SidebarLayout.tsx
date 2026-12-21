import { Menu } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Outlet, useLocation } from 'react-router'
import { RooBackdrop } from '@/components/layout/RooBackdrop'
import { AppSidebar } from '@/components/sidebar/AppSidebar'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent } from '@/components/ui/sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import { RpcClientProvider } from '@/lib/rpc/RpcClientProvider'
import {
  browserLookStorage,
  newTabLayoutStorage,
} from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { cn } from '@/lib/utils'
import { ActiveConversationProvider } from '@/modules/conversations/active-conversation-context'
import { ShortcutsDialog } from '@/screens/newtab/index/ShortcutsDialog'

const COLLAPSE_DELAY = 150

const SidebarLayoutContent: FC = () => {
  const location = useLocation()
  const isChatPage = location.pathname === '/home/chat'
  const [look] = useStoredValue(browserLookStorage, 'new')
  const [centeredHome] = useStoredValue(newTabLayoutStorage, true)
  const useHomeMenu =
    look === 'new' && centeredHome && location.pathname === '/home'
  // The home page draws its own backdrop behind the composer.
  const showBackdrop = location.pathname !== '/home'
  const isMobile = useIsMobile()
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [shortcutsDialogOpen, setShortcutsDialogOpen] = useState(false)
  const sidebarRef = useRef<HTMLDivElement>(null)
  const collapseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const openShortcuts = useCallback(() => {
    setShortcutsDialogOpen(true)
  }, [])

  useEffect(() => {
    setMobileOpen(false)
  }, [])

  useEffect(() => {
    return () => {
      if (collapseTimeoutRef.current) {
        clearTimeout(collapseTimeoutRef.current)
      }
    }
  }, [])

  const handleMouseEnter = useCallback(() => {
    if (collapseTimeoutRef.current) {
      clearTimeout(collapseTimeoutRef.current)
      collapseTimeoutRef.current = null
    }
    setSidebarOpen(true)
  }, [])

  const handleMouseLeave = useCallback(() => {
    collapseTimeoutRef.current = setTimeout(() => {
      // Keyboard focus keeps the rail open even when the pointer leaves it.
      if (!sidebarRef.current?.contains(document.activeElement))
        setSidebarOpen(false)
    }, COLLAPSE_DELAY)
  }, [])

  if (useHomeMenu) {
    return (
      <RpcClientProvider>
        <main className="roo-v13-main">
          <button
            type="button"
            className="roo-v13-home-menu"
            onClick={() => setMobileOpen(true)}
            aria-label="Open Roo navigation"
          >
            <Menu size={15} />
          </button>
          <Outlet />
        </main>
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetContent side="left" className="w-72 bg-background p-2">
            <AppSidebar
              expanded
              onOpenShortcuts={openShortcuts}
              onNavigate={() => setMobileOpen(false)}
            />
          </SheetContent>
        </Sheet>
        <ShortcutsDialog
          open={shortcutsDialogOpen}
          onOpenChange={setShortcutsDialogOpen}
        />
      </RpcClientProvider>
    )
  }

  if (isMobile) {
    return (
      <RpcClientProvider>
        <div
          className={cn(
            'relative flex flex-col bg-background',
            isChatPage ? 'h-dvh' : 'min-h-screen',
          )}
        >
          {showBackdrop && <RooBackdrop />}
          <header className="relative flex h-14 shrink-0 items-center gap-2 px-4">
            <Button
              variant="ghost"
              size="icon"
              className="-ml-1 size-7"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
            >
              <Menu className="size-4" />
            </Button>
            <span className="font-semibold">Roo</span>
          </header>
          {isChatPage ? (
            <main className="relative min-h-0 flex-1 overflow-hidden">
              <Outlet />
            </main>
          ) : (
            <main className="roo-glass-content relative flex-1 overflow-y-auto">
              <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8">
                <Outlet />
              </div>
            </main>
          )}
          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetContent side="left" className="w-72 bg-background p-2">
              <AppSidebar
                expanded
                onOpenShortcuts={openShortcuts}
                onNavigate={() => setMobileOpen(false)}
              />
            </SheetContent>
          </Sheet>
          <ShortcutsDialog
            open={shortcutsDialogOpen}
            onOpenChange={setShortcutsDialogOpen}
          />
        </div>
      </RpcClientProvider>
    )
  }

  return (
    <RpcClientProvider>
      {/* pl-[72px] offsets all content by the collapsed rail (56px) plus its 8px margin on each side, so it never sits under the rail */}
      <div className="relative min-h-screen bg-background pl-[72px]">
        {showBackdrop && <RooBackdrop />}
        {/* Sidebar - fixed overlay */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: hover interactions needed */}
        <div
          ref={sidebarRef}
          className="fixed inset-y-0 left-0 z-40 p-2"
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onFocusCapture={handleMouseEnter}
          onBlurCapture={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget) &&
              !event.currentTarget.matches(':hover')
            )
              handleMouseLeave()
          }}
        >
          <AppSidebar expanded={sidebarOpen} onOpenShortcuts={openShortcuts} />
        </div>

        {isChatPage ? (
          // The expanded rail adds 200px beyond the 56px already reserved.
          // Keep the transcript readable while browsing history in narrow windows.
          <main
            className={cn(
              'relative h-dvh overflow-hidden transition-[margin] duration-200',
              sidebarOpen && 'ml-[200px]',
            )}
          >
            <Outlet />
          </main>
        ) : (
          <main className="roo-glass-content relative min-h-screen overflow-y-auto">
            <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8">
              <Outlet />
            </div>
          </main>
        )}
      </div>
      <ShortcutsDialog
        open={shortcutsDialogOpen}
        onOpenChange={setShortcutsDialogOpen}
      />
    </RpcClientProvider>
  )
}

export const SidebarLayout: FC = () => (
  <ActiveConversationProvider>
    <SidebarLayoutContent />
  </ActiveConversationProvider>
)
