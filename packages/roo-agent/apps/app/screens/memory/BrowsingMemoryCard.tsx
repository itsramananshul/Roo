import { zodResolver } from '@hookform/resolvers/zod'
import { History, Trash2, X } from 'lucide-react'
import { type FC, useState } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod/v3'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import type { BrowsingMemorySettings } from '@/modules/browsing-memory/browsing-memory.api'
import {
  parseDomainLines,
  RETENTION_OPTIONS,
} from '@/modules/browsing-memory/browsing-memory.helpers'
import {
  useBrowsingMemoryMutations,
  useBrowsingMemorySettings,
  useForgetSiteRecipes,
  useSiteRecipeCount,
} from '@/modules/browsing-memory/browsing-memory.hooks'

const exclusionsSchema = z.object({
  domains: z
    .string()
    .max(20_000, 'That list is too long')
    .refine((text) => parseDomainLines(text).length <= 500, {
      message: 'Keep the list to 500 sites or fewer',
    }),
})

type ExclusionsValues = z.infer<typeof exclusionsSchema>

/**
 * Settings for browsing memory: the opt-in switch, retention, the editable
 * exclusion list (seeded with bank/health/government defaults), per-site
 * pauses made from the side panel, "delete everything", and forgetting the
 * site steps the assistant learned from chats.
 */
export const BrowsingMemoryCard: FC = () => {
  const { data: settings, error } = useBrowsingMemorySettings()
  const { update, pause, deleteAll } = useBrowsingMemoryMutations()
  const [confirmDelete, setConfirmDelete] = useState(false)

  const retentionOptions = settings
    ? [...new Set([...RETENTION_OPTIONS, settings.retentionDays])].sort(
        (a, b) => a - b,
      )
    : RETENTION_OPTIONS

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <History className="h-4 w-4" />
          Browsing memory
        </CardTitle>
        <CardDescription>
          Remember the text of pages you visit in Roo so you and the assistant
          can find them again ("that article about X I read last week"). On
          unless you turn it off. Everything stays on this device; incognito
          windows, browser pages, and pages with password or payment fields are
          never saved.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {error && (
          <p className="text-destructive text-sm">
            Could not load browsing memory: {error.message}
          </p>
        )}
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="font-medium text-sm">Remember pages I visit</p>
            <p className="text-muted-foreground text-xs">
              {settings
                ? `${settings.pageCount} page${settings.pageCount === 1 ? '' : 's'} remembered`
                : 'Loading…'}
            </p>
          </div>
          <Switch
            aria-label="Remember pages I visit"
            checked={settings?.enabled ?? false}
            disabled={!settings || update.isPending}
            onCheckedChange={(enabled) => update.mutate({ enabled })}
          />
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="font-medium text-sm">Keep pages for</p>
            <p className="text-muted-foreground text-xs">
              Older visits are deleted automatically.
            </p>
          </div>
          <Select
            value={settings ? String(settings.retentionDays) : undefined}
            disabled={!settings || update.isPending}
            onValueChange={(value) =>
              update.mutate({ retentionDays: Number(value) })
            }
          >
            <SelectTrigger className="w-32" aria-label="Keep pages for">
              <SelectValue placeholder="…" />
            </SelectTrigger>
            <SelectContent>
              {retentionOptions.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {days} days
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {settings && settings.pausedHosts.length > 0 && (
          <div className="space-y-2">
            <p className="font-medium text-sm">Paused sites</p>
            <div className="flex flex-wrap gap-1.5">
              {settings.pausedHosts.map((host) => (
                <Badge key={host} variant="secondary" className="gap-1">
                  {host}
                  <button
                    type="button"
                    className="cursor-pointer rounded-sm opacity-70 hover:opacity-100"
                    title={`Resume remembering ${host}`}
                    onClick={() => pause.mutate({ host, paused: false })}
                  >
                    <X className="h-3 w-3" />
                    <span className="sr-only">Resume {host}</span>
                  </button>
                </Badge>
              ))}
            </div>
          </div>
        )}

        {settings && (
          <ExclusionsForm
            key={settings.excludedDomains.join('\n')}
            settings={settings}
            saving={update.isPending}
            onSave={(excludedDomains, onError) =>
              update.mutate({ excludedDomains }, { onError })
            }
          />
        )}

        <div className="flex items-center justify-between gap-4 border-t pt-4">
          <p className="text-muted-foreground text-xs">
            Removes every remembered page now. Settings are kept.
          </p>
          <Button
            variant="destructive"
            size="sm"
            disabled={!settings || deleteAll.isPending}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 className="h-4 w-4" />
            Delete everything
          </Button>
        </div>
        <LearnedSiteSteps />
        {/* A list that was not saved says so under the list itself. */}
        {update.error && !update.variables?.excludedDomains && (
          <p className="text-destructive text-xs">{update.error.message}</p>
        )}
        {pause.error && (
          <p className="text-destructive text-xs">{pause.error.message}</p>
        )}
        {deleteAll.error && (
          <p className="text-destructive text-xs">{deleteAll.error.message}</p>
        )}
      </CardContent>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete all remembered pages?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes every page browsing memory has saved, and the site
              steps the assistant learned from your chats. It cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleteAll.mutate()}>
              Delete everything
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}

/**
 * Site steps the assistant learned from finished chats, so it can repeat a
 * similar task on that site faster. Kept on this device; this forgets them.
 */
const LearnedSiteSteps: FC = () => {
  const { data: count, error } = useSiteRecipeCount()
  const forget = useForgetSiteRecipes()

  return (
    <div className="space-y-1 border-t pt-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="font-medium text-sm">Learned site steps</p>
          <p className="text-muted-foreground text-xs">
            Steps the assistant reuses on sites it has worked on before. Text
            you typed is kept only when your request contained it.
            {count !== undefined && ` ${count} saved.`}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!count || forget.isPending}
          onClick={() => forget.mutate()}
        >
          <Trash2 className="h-4 w-4" />
          Forget learned site steps
        </Button>
      </div>
      {error && (
        <p className="text-destructive text-xs">
          Could not load learned site steps: {error.message}
        </p>
      )}
      {forget.error && (
        <p className="text-destructive text-xs">{forget.error.message}</p>
      )}
    </div>
  )
}

const ExclusionsForm: FC<{
  settings: BrowsingMemorySettings
  saving: boolean
  onSave: (domains: string[], onError: (error: Error) => void) => void
}> = ({ settings, saving, onSave }) => {
  const form = useForm<ExclusionsValues>({
    resolver: zodResolver(exclusionsSchema),
    defaultValues: { domains: settings.excludedDomains.join('\n') },
  })

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit((values) =>
          onSave(parseDomainLines(values.domains), (error) =>
            form.setError('domains', { message: error.message }),
          ),
        )}
        className="space-y-2"
      >
        <FormField
          control={form.control}
          name="domains"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Never remember these sites</FormLabel>
              <FormControl>
                <Textarea
                  rows={6}
                  spellCheck={false}
                  className="font-mono text-xs"
                  {...field}
                />
              </FormControl>
              <FormDescription>
                One site per line. Each covers its subdomains, so "gov" covers
                every .gov site. Starts with common banking, health and
                government sites; edit it freely.
              </FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() =>
              form.setValue(
                'domains',
                settings.defaultExcludedDomains.join('\n'),
                { shouldDirty: true },
              )
            }
          >
            Reset to defaults
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={saving || !form.formState.isDirty}
          >
            Save list
          </Button>
        </div>
      </form>
    </Form>
  )
}
