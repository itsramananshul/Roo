import type { Playbook } from '@roo/server'
import { Globe, Pencil, Play, Trash2 } from 'lucide-react'
import type { FC } from 'react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { DomainText } from '@/components/elements/domain-text'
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
import { stagePendingHomeMessage } from '@/modules/chat/pending-home-message'
import { usePlaybooks } from '@/modules/playbooks/playbooks.hooks'
import { EditPlaybookDialog } from './EditPlaybookDialog'
import { RecordDemonstration } from './RecordDemonstration'

/** The prompt a "Run" hands to a new chat; the agent resolves it with playbook_run. */
function runPlaybookPrompt(name: string): string {
  return `Run playbook ${name}`
}

/**
 * Saved playbooks: skills the assistant can replay by name, and site
 * playbooks it is shown whenever the active tab is on their site. Recorded
 * from chats with "Save as playbook" or saved by the assistant on request.
 *
 * @public
 */
export const PlaybooksPage: FC = () => {
  const navigate = useNavigate()
  const { playbooks, isLoading, error, updatePlaybook, deletePlaybook } =
    usePlaybooks()
  const [editing, setEditing] = useState<Playbook | null>(null)
  const [deleting, setDeleting] = useState<Playbook | null>(null)

  const skills = playbooks.filter((playbook) => playbook.kind === 'skill')
  const sites = playbooks.filter((playbook) => playbook.kind === 'site')

  // A run is a fresh chat on the home page, the same hand-off the home
  // search bar uses; the agent looks the playbook up by name.
  const run = (playbook: Playbook) => {
    const search = new URLSearchParams({
      handoff: stagePendingHomeMessage({
        text: runPlaybookPrompt(playbook.name),
        attachments: [],
      }),
    })
    navigate(`/home/chat?${search.toString()}`)
  }

  const renderRow = (playbook: Playbook) => (
    <div
      key={playbook.id}
      className="flex flex-wrap items-start gap-3 px-4 py-3"
    >
      <div className="min-w-0 flex-[1_1_12rem] space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-medium text-sm">{playbook.name}</p>
          {playbook.domain && (
            <Badge
              variant="outline"
              className="max-w-full gap-1 whitespace-normal font-normal"
            >
              <Globe className="size-3 shrink-0" />
              <DomainText domain={playbook.domain} />
            </Badge>
          )}
        </div>
        {playbook.description && (
          <p className="text-muted-foreground text-xs">
            {playbook.description}
          </p>
        )}
        <p className="text-muted-foreground text-xs">
          {playbook.useCount === 0
            ? 'Never run'
            : `Run ${playbook.useCount} ${playbook.useCount === 1 ? 'time' : 'times'}`}
        </p>
      </div>
      <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center gap-1">
        <Button size="sm" variant="secondary" onClick={() => run(playbook)}>
          <Play className="size-4" />
          Run
        </Button>
        <Button
          size="icon"
          variant="ghost"
          title="Edit playbook"
          onClick={() => {
            updatePlaybook.reset()
            setEditing(playbook)
          }}
        >
          <Pencil className="size-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          title="Delete playbook"
          onClick={() => setDeleting(playbook)}
        >
          <Trash2 className="size-4" />
        </Button>
      </div>
    </div>
  )

  const renderSection = (
    title: string,
    description: string,
    items: Playbook[],
    empty: string,
  ) => (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="text-muted-foreground text-sm">{empty}</p>
        ) : (
          <div className="divide-y rounded-xl border">
            {items.map(renderRow)}
          </div>
        )}
      </CardContent>
    </Card>
  )

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div>
        <h1 className="font-semibold text-2xl">Playbooks</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          Procedures the assistant can repeat. Save one from any chat with "Save
          as playbook", ask the assistant to remember how to do something, or
          record yourself doing it once. Everything stays on this device.
        </p>
      </div>

      <RecordDemonstration />

      {error && (
        <p className="text-destructive text-sm">
          Could not load playbooks: {error.message}
        </p>
      )}

      {isLoading ? (
        <p className="text-muted-foreground text-sm">Loading playbooks…</p>
      ) : (
        <>
          {renderSection(
            'Skills',
            'Whole tasks, run by name. Ask "Run playbook <name>" in any chat.',
            skills,
            'No skills yet. Use "Save as playbook" under a finished answer.',
          )}
          {renderSection(
            'Site playbooks',
            'Standing guidance for one site, shown to the assistant whenever you are on it.',
            sites,
            'No site playbooks yet. Ask the assistant to remember how a site works.',
          )}
        </>
      )}

      {editing && (
        <EditPlaybookDialog
          playbook={editing}
          isSaving={updatePlaybook.isPending}
          error={updatePlaybook.error?.message}
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
          onSave={(patch) =>
            updatePlaybook.mutate(
              { id: editing.id, patch },
              { onSuccess: () => setEditing(null) },
            )
          }
        />
      )}

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{deleting?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              The assistant will no longer be able to run or see this playbook.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleting) deletePlaybook.mutate(deleting.id)
                setDeleting(null)
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
