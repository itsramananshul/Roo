import { afterEach, expect, it } from 'bun:test'
import { handlersOf, removeDialog, showDialog } from '@/lib/testing/dialog-dom'

let focused: HTMLElement | null = null
Object.defineProperty(document, 'activeElement', {
  configurable: true,
  get: () => (focused?.isConnected ? focused : document.body),
})
Object.defineProperty(HTMLElement.prototype, 'focus', {
  configurable: true,
  value(this: HTMLElement) {
    if (!this.isConnected) return
    focused = this
    this.dispatchEvent(new window.Event('focusin', { bubbles: true }))
  },
})

const { act, createElement, useState } = await import('react')
const { Dialog, DialogContent, DialogTitle } = await import('./dialog')
const { Sheet, SheetContent, SheetTitle } = await import('./sheet')
const { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogTitle } =
  await import('./alert-dialog')

afterEach(async () => {
  focused = null
  await removeDialog()
})

let close = () => {}

function Page({ kind }: { kind: 'dialog' | 'sheet' | 'alert' }) {
  const [open, setOpen] = useState(false)
  close = () => setOpen(false)
  const content =
    kind === 'dialog' ? (
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Title</DialogTitle>
          <button type="button" onClick={() => setOpen(false)}>
            Done
          </button>
        </DialogContent>
      </Dialog>
    ) : kind === 'sheet' ? (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetTitle>Title</SheetTitle>
          <button type="button" onClick={() => setOpen(false)}>
            Done
          </button>
        </SheetContent>
      </Sheet>
    ) : (
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogTitle>Title</AlertDialogTitle>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <button type="button" onClick={() => setOpen(false)}>
            Done
          </button>
        </AlertDialogContent>
      </AlertDialog>
    )
  return (
    <div>
      <button type="button" id="open" onClick={() => setOpen(true)}>
        Open
      </button>
      {open && content}
    </div>
  )
}

function MenuPage() {
  const [menuOpen, setMenuOpen] = useState(true)
  const [dialogOpen, setDialogOpen] = useState(false)
  return (
    <div>
      <button type="button" id="menu">
        More
      </button>
      {menuOpen && (
        <button
          type="button"
          id="item"
          onClick={() => {
            setMenuOpen(false)
            setDialogOpen(true)
          }}
        >
          Open dialog
        </button>
      )}
      {dialogOpen && (
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent>
            <DialogTitle>Title</DialogTitle>
            <button type="button" onClick={() => setDialogOpen(false)}>
              Done
            </button>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

it('returns focus to the menu button when the menu item that opened it is gone', async () => {
  await showDialog(createElement(MenuPage))
  const menu = document.getElementById('menu') as HTMLElement
  const item = document.getElementById('item') as HTMLElement
  menu.focus()
  item.focus()
  await act(async () => {
    handlersOf(item).onClick({ defaultPrevented: false })
    await new Promise((done) => setTimeout(done, 0))
  })
  expect(document.activeElement === menu).toBe(false)
  await act(async () => {
    document
      .querySelector('[role=dialog] button:last-of-type')
      ?.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20))
  })
  expect(document.activeElement === menu).toBe(true)
})

function KeepsOpenerPage() {
  const [menuOpen, setMenuOpen] = useState(true)
  const [dialogOpen, setDialogOpen] = useState(false)
  return (
    <div>
      <button type="button" id="menu">
        More
      </button>
      {menuOpen && (
        <button type="button" id="item" onClick={() => setDialogOpen(true)}>
          Open dialog
        </button>
      )}
      <button type="button" onClick={() => setMenuOpen(false)}>
        Hide menu
      </button>
      {dialogOpen && (
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent>
            <DialogTitle>Title</DialogTitle>
            <button type="button" onClick={() => setDialogOpen(false)}>
              Done
            </button>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

it('returns focus to the menu button when the opener is removed while the dialog is open', async () => {
  await showDialog(createElement(KeepsOpenerPage))
  const menu = document.getElementById('menu') as HTMLElement
  const item = document.getElementById('item') as HTMLElement
  menu.focus()
  item.focus()
  await act(async () => {
    handlersOf(item).onClick({ defaultPrevented: false })
    await new Promise((done) => setTimeout(done, 0))
  })
  await act(async () => {
    item.remove()
  })
  await act(async () => {
    document
      .querySelector('[role=dialog] button:last-of-type')
      ?.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((done) => setTimeout(done, 20))
  })
  expect(document.activeElement === menu).toBe(true)
})

for (const kind of ['dialog', 'sheet', 'alert'] as const) {
  it(`returns focus to the button that opened the ${kind}`, async () => {
    await showDialog(createElement(Page, { kind }))
    const open = document.getElementById('open') as HTMLElement
    open.focus()
    await act(async () => {
      handlersOf(open).onClick({ defaultPrevented: false })
      await new Promise((done) => setTimeout(done, 0))
    })
    expect(document.activeElement === open).toBe(false)
    await act(async () => {
      close()
    })
    await act(async () => {
      await new Promise((done) => setTimeout(done, 20))
    })
    expect(document.activeElement === open).toBe(true)
  })
}
