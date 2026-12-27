import { Check, Copy, ExternalLink } from 'lucide-react'
import type { ComponentProps, FC } from 'react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

type MarkdownLinkProps = Omit<ComponentProps<'a'>, 'href'> & {
  href?: string
  node?: unknown
}

/**
 * Links in a reply: a real anchor so copy and table exports keep the address.
 * A link to a place in the same reply scrolls there; an external one asks
 * before opening, as before.
 */
export const MarkdownLink: FC<MarkdownLinkProps> = ({
  href,
  children,
  className,
  node: _node,
  onClick,
  ...props
}) => {
  const [pending, setPending] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const classes = cn(
    'wrap-anywhere font-medium text-primary underline',
    className,
  )

  if (!href || href === 'streamdown:incomplete-link') {
    return (
      <a {...props} className={classes} data-streamdown="link">
        {children}
      </a>
    )
  }

  if (href.startsWith('#')) {
    return (
      <a
        {...props}
        href={href}
        className={classes}
        data-streamdown="link"
        onClick={(event) => {
          onClick?.(event)
          if (event.defaultPrevented) return
          event.preventDefault()
          let id = href.slice(1)
          try {
            id = decodeURIComponent(id)
          } catch {
            // Keep the id as written when it is not percent-encoded.
          }
          if (!id) return
          const link = event.currentTarget
          const messageRoot = link.closest('[data-message-id]')
          let target: Element | null = null
          for (
            let container = link.parentElement;
            container;
            container = container.parentElement
          ) {
            target =
              Array.from(container.querySelectorAll('[id]')).find(
                (element) => element.id === id,
              ) ?? null
            if (target || container === messageRoot) break
          }
          target?.scrollIntoView({ block: 'start' })
        }}
      >
        {children}
      </a>
    )
  }

  return (
    <>
      <a
        {...props}
        href={href}
        rel="noreferrer"
        className={classes}
        data-streamdown="link"
        onClick={(event) => {
          onClick?.(event)
          if (event.defaultPrevented) return
          event.preventDefault()
          setCopied(false)
          setPending(href)
        }}
      >
        {children}
      </a>
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPending(null)
            setCopied(false)
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ExternalLink className="size-5" aria-hidden="true" />
              Open external link?
            </DialogTitle>
            <DialogDescription>
              You&apos;re about to visit an external website.
            </DialogDescription>
          </DialogHeader>
          <div className="break-all rounded-md bg-muted p-3 font-mono text-sm">
            {pending}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                if (!pending) return
                navigator.clipboard
                  .writeText(pending)
                  .then(() => setCopied(true))
                  .catch(() => {})
              }}
            >
              {copied ? (
                <Check className="size-3.5" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
              {copied ? 'Copied' : 'Copy link'}
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (!pending) return
                window.open(pending, '_blank', 'noreferrer')
                setPending(null)
              }}
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Open link
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
