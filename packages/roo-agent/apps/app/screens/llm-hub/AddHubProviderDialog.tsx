import { zodResolver } from '@hookform/resolvers/zod'
import type { FC } from 'react'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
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
import { logError } from '@/lib/log-error'
import { type LlmHubProvider, toHubUrl } from './models'

const formSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Provider name is required')
    .max(50, 'Name must be 50 characters or less'),
  url: z
    .string()
    .trim()
    .min(1, 'URL is required')
    .refine((value) => toHubUrl(value) !== null, {
      message: 'Please enter a valid URL',
    }),
})

type FormValues = z.infer<typeof formSchema>

export interface AddHubProviderDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialValues?: LlmHubProvider | null
  onSave: (provider: LlmHubProvider) => Promise<void>
}

export const AddHubProviderDialog: FC<AddHubProviderDialogProps> = ({
  open,
  onOpenChange,
  initialValues,
  onSave,
}) => {
  const isEditing = !!initialValues

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { name: '', url: '' },
  })

  useEffect(() => {
    if (open) {
      form.reset(
        initialValues
          ? { name: initialValues.name, url: initialValues.url }
          : { name: '', url: '' },
      )
    }
  }, [open, initialValues, form])

  const onSubmit = async (values: FormValues) => {
    // The buttons still work while the dialog fades out. A second click there
    // must not save again.
    if (!open) return
    const url = toHubUrl(values.url)
    if (!url) return

    // A failed save keeps the dialog and what was typed in it.
    try {
      await onSave({ name: values.name, url })
    } catch (error) {
      toast.error('Couldn’t save the provider. Please try again.')
      logError(error, { message: 'Failed to save a chat hub provider' })
      return
    }
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? 'Edit Provider' : 'Add Custom Provider'}
          </DialogTitle>
          <DialogDescription>
            {isEditing
              ? 'Update your custom AI chat provider.'
              : 'Add a new AI chat provider for quick access.'}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Provider Name</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g., DeepSeek" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="url"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>URL</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g., chat.deepseek.com" {...field} />
                  </FormControl>
                  <FormDescription>
                    The web address of the AI chat service
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <DialogFooter className="gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                {isEditing ? 'Update' : 'Add'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
