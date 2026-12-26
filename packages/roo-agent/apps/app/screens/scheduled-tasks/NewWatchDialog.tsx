import { zodResolver } from '@hookform/resolvers/zod'
import type { FC } from 'react'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod/v3'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { failureReason } from '@/lib/server-error'
import type { NewPageWatch } from '@/modules/schedules/watches.api'

/** Mirrors the server's bounds in lib/watches/watch-input.ts. */
const MAX_INTERVAL_MINUTES = 7 * 24 * 60

const formSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1, 'URL is required')
    .refine((value) => {
      try {
        const { protocol } = new URL(value)
        return protocol === 'http:' || protocol === 'https:'
      } catch {
        return false
      }
    }, 'Enter a full http(s) address, e.g. https://example.com/pricing'),
  name: z.string().trim().max(200).optional(),
  selector: z.string().trim().max(500).optional(),
  intervalMinutes: z
    .number({ invalid_type_error: 'Enter a number of minutes' })
    .int()
    .min(1, 'At least 1 minute')
    .max(MAX_INTERVAL_MINUTES, 'At most one week'),
})

type FormValues = z.infer<typeof formSchema>

const EMPTY: FormValues = {
  url: '',
  name: '',
  selector: '',
  intervalMinutes: 60,
}

export interface NewWatchDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSave: (watch: NewPageWatch) => Promise<void>
}

export const NewWatchDialog: FC<NewWatchDialogProps> = ({
  open,
  onOpenChange,
  onSave,
}) => {
  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: EMPTY,
  })

  useEffect(() => {
    if (open) form.reset(EMPTY)
  }, [open, form])

  const onSubmit = async (values: FormValues) => {
    try {
      await onSave({
        url: values.url,
        name: values.name || undefined,
        selector: values.selector || null,
        intervalMinutes: values.intervalMinutes,
      })
      onOpenChange(false)
    } catch (error) {
      form.setError('root', {
        message: failureReason(error) ?? 'Could not save the watch',
      })
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Watch a page</DialogTitle>
          <DialogDescription>
            Roo checks the page in your browser on a schedule, so pages you are
            logged in to work too, and notifies you when its text changes.
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="url"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>URL</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="https://example.com/pricing"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Name</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g., Competitor pricing" {...field} />
                  </FormControl>
                  <FormDescription>
                    Optional. Defaults to the page address.
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="selector"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>CSS selector</FormLabel>
                    <FormControl>
                      <Input placeholder="#price (optional)" {...field} />
                    </FormControl>
                    <FormDescription>
                      Watch only part of the page.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="intervalMinutes"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Check every (minutes)</FormLabel>
                    <FormControl>
                      <Input
                        type="number"
                        min={1}
                        max={MAX_INTERVAL_MINUTES}
                        value={field.value ?? ''}
                        onChange={(e) =>
                          field.onChange(
                            e.target.value ? Number(e.target.value) : undefined,
                          )
                        }
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            {form.formState.errors.root && (
              <p className="text-destructive text-sm">
                {form.formState.errors.root.message}
              </p>
            )}
            <DialogFooter className="gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                Watch page
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
