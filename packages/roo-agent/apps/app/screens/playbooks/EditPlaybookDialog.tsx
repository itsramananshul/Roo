import { zodResolver } from '@hookform/resolvers/zod'
import type { Playbook } from '@roo/server'
import { PLAYBOOK_LIMITS } from '@roo/shared/constants/limits'
import type { FC } from 'react'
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
import { Textarea } from '@/components/ui/textarea'
import type { UpdatePlaybookPatch } from '@/modules/playbooks/playbooks.hooks'

const formSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(120),
    description: z.string().trim().max(500),
    kind: z.enum(['skill', 'site']),
    domain: z.string().trim().max(253),
    steps: z
      .string()
      .trim()
      .min(1, 'Steps are required')
      .max(PLAYBOOK_LIMITS.STEPS_MAX_CHARS),
  })
  .refine((values) => values.kind !== 'site' || values.domain.length > 0, {
    message: 'A site playbook needs a site, e.g. github.com',
    path: ['domain'],
  })

type FormValues = z.infer<typeof formSchema>

export interface EditPlaybookDialogProps {
  playbook: Playbook
  isSaving: boolean
  error?: string
  onOpenChange: (open: boolean) => void
  onSave: (patch: UpdatePlaybookPatch) => void
}

/** Edits a playbook's name, description, site and Markdown steps. */
export const EditPlaybookDialog: FC<EditPlaybookDialogProps> = ({
  playbook,
  isSaving,
  error,
  onOpenChange,
  onSave,
}) => {
  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      name: playbook.name,
      description: playbook.description,
      kind: playbook.kind,
      domain: playbook.domain ?? '',
      steps: playbook.steps,
    },
  })

  const onSubmit = (values: FormValues) => {
    onSave({
      name: values.name,
      description: values.description,
      steps: values.steps,
      ...(values.kind === 'site' && { domain: values.domain }),
    })
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Edit playbook</DialogTitle>
          <DialogDescription>
            Steps are plain Markdown the assistant follows when it runs this
            playbook. Never put passwords or codes here.
          </DialogDescription>
        </DialogHeader>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Name</FormLabel>
                  <FormControl>
                    <Input maxLength={120} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Description</FormLabel>
                  <FormControl>
                    <Input maxLength={500} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            {playbook.kind === 'site' && (
              <FormField
                control={form.control}
                name="domain"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Site</FormLabel>
                    <FormDescription>
                      Shown to the assistant whenever the active tab is on this
                      site or one of its subdomains.
                    </FormDescription>
                    <FormControl>
                      <Input
                        placeholder="github.com"
                        maxLength={253}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            <FormField
              control={form.control}
              name="steps"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Steps</FormLabel>
                  <FormControl>
                    <Textarea
                      rows={14}
                      className="font-mono text-xs"
                      maxLength={PLAYBOOK_LIMITS.STEPS_MAX_CHARS}
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            {error && <p className="text-destructive text-sm">{error}</p>}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isSaving}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
