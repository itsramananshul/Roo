import { Menu } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { Outlet, useLocation } from 'react-router'
import { RooBackdrop } from '@/components/layout/RooBackdrop'
import { SettingsSidebar } from '@/components/sidebar/SettingsSidebar'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent } from '@/components/ui/sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import { RpcClientProvider } from '@/lib/rpc/RpcClientProvider'

export const SettingsSidebarLayout: FC = () => {
  const location = useLocation()
  const isMobile = useIsMobile()
  const [mobileOpen, setMobileOpen] = useState(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: close the mobile sheet whenever the route changes
  useEffect(() => {
    setMobileOpen(false)
  }, [location.pathname])

  if (isMobile) {
    return (
      <RpcClientProvider>
        <div className="roo-settings relative flex min-h-screen flex-col bg-background">
          <RooBackdrop />
          <header className="relative flex h-14 shrink-0 items-center gap-2 border-b px-4">
            <Button
              variant="ghost"
              size="icon"
              className="-ml-1 size-7"
              onClick={() => setMobileOpen(true)}
            >
              <Menu className="size-4" />
            </Button>
            <span className="font-semibold">Settings</span>
          </header>
          <main className="roo-settings-main roo-glass-content relative flex-1 overflow-y-auto overflow-x-hidden">
            <div className="roo-settings-content mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8">
              <Outlet />
            </div>
          </main>
          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetContent side="left" className="w-72 bg-background p-2">
              <SettingsSidebar />
            </SheetContent>
          </Sheet>
        </div>
      </RpcClientProvider>
    )
  }

  return (
    <RpcClientProvider>
      <div className="roo-settings relative flex h-screen bg-background">
        <RooBackdrop />
        <div className="roo-settings-rail relative shrink-0 p-3 pr-0">
          <SettingsSidebar />
        </div>
        <main className="roo-settings-main roo-glass-content relative flex-1 overflow-y-auto overflow-x-hidden">
          <div className="roo-settings-content mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8">
            <Outlet />
          </div>
        </main>
      </div>
    </RpcClientProvider>
  )
}
