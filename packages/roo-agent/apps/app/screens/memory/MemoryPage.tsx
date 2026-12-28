import type { MemoryNote, MemoryNoteKind } from '@roo/server'
import { Globe, Pencil, Pin, PinOff, Plus, Search, Trash2 } from 'lucide-react'
import type { FC, FormEvent } from 'react'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useMemory } from '@/modules/memory/memory.hooks'
import { BrowsingMemoryCard } from './BrowsingMemoryCard'
import { SecretsCard } from './SecretsCard'

const KINDS: Array<{ value: MemoryNoteKind; label: string }> = [
  { value: 'fact', label: 'Fact' },
  { value: 'preference', label: 'Preference' },
  { value: 'project', label: 'Project' },
  { value: 'instruction', label: 'Instruction' },
  { value: 'person', label: 'Person' },
  { value: 'site_rule', label: 'Site rule' },
]

type KindFilter = MemoryNoteKind | 'all'

const kindLabel = (kind: MemoryNoteKind) =>
  KINDS.find((item) => item.value === kind)?.label ?? kind

/**
 * Inspectable personal memory. Everything the assistant has learned lives
 * here in the local database; the switches disable learning and history recall
 * independently, and deleting a note removes it from future prompts.
 *
 * @public
 */
export const MemoryPage: FC = () => {
  const [search, setSearch] = useState('')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const {
    settings,
    notes,
    summaries,
    isLoading,
    error,
    updateSettings,
    addNote,
    updateNote,
    deleteNote,
  } = useMemory(search, kindFilter)
  const [draft, setDraft] = useState('')
  const [draftKind, setDraftKind] = useState<MemoryNoteKind>('fact')
  const [draftScope, setDraftScope] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [editingScope, setEditingScope] = useState('')

  // A site rule is only ever shown on its own site, so it needs one.
  const draftNeedsScope = draftKind === 'site_rule' && !draftScope.trim()

  const submitNote = (event: FormEvent) => {
    event.preventDefault()
    const text = draft.trim()
    if (!text || draftNeedsScope) return
    addNote.mutate(
      {
        text,
        kind: draftKind,
        ...(draftScope.trim() && { scope: draftScope.trim() }),
      },
      {
        onSuccess: () => {
          setDraft('')
          setDraftKind('fact')
          setDraftScope('')
        },
      },
    )
  }

  const startEdit = (note: MemoryNote) => {
    setEditingId(note.id)
    setEditingText(note.text)
    setEditingScope(note.scope ?? '')
  }

  const saveEdit = (note: MemoryNote) => {
    const text = editingText.trim()
    const scope = editingScope.trim() || null
    const patch = {
      ...(text && text !== note.text && { text }),
      ...(scope !== note.scope && { scope }),
    }
    if (!Object.keys(patch).length) {
      setEditingId(null)
      return
    }
    updateNote.mutate(
      { id: note.id, patch },
      { onSuccess: () => setEditingId(null) },
    )
  }

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div>
        <h1 className="font-semibold text-2xl">Memory</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          What the assistant remembers about you. It learns from conversations
          and from notes you add here, and everything stays on this device.
        </p>
      </div>

      {error && (
        <p className="text-destructive text-sm">
          Could not load memory: {error.message}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Learning</CardTitle>
          <CardDescription>
            The two sources work independently. Turning one off never deletes
            what is already stored.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-medium text-sm">Learn notes from chats</p>
              <p className="text-muted-foreground text-xs">
                Standing facts, preferences and projects, extracted after each
                completed turn.
              </p>
            </div>
            <Switch
              aria-label="Learn notes from chats"
              checked={settings?.notesEnabled ?? false}
              disabled={!settings || updateSettings.isPending}
              onCheckedChange={(notesEnabled) =>
                updateSettings.mutate({ notesEnabled })
              }
            />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-medium text-sm">Recall past conversations</p>
              <p className="text-muted-foreground text-xs">
                Search short summaries of earlier chats when a question looks
                related.
              </p>
            </div>
            <Switch
              aria-label="Recall past conversations"
              checked={settings?.historyEnabled ?? false}
              disabled={!settings || updateSettings.isPending}
              onCheckedChange={(historyEnabled) =>
                updateSettings.mutate({ historyEnabled })
              }
            />
          </div>
          {updateSettings.error && (
            <p className="text-destructive text-sm">
              Could not change the setting: {updateSettings.error.message}
            </p>
          )}
        </CardContent>
      </Card>

      <BrowsingMemoryCard />

      <SecretsCard />

      <Card>
        <CardHeader>
          <CardTitle>Add a note</CardTitle>
          <CardDescription>
            Notes you write are kept even when automatic learning is off.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={submitNote}
            className="flex flex-wrap items-center gap-2"
          >
            <Input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={
                draftKind === 'site_rule'
                  ? 'e.g. Open pull requests in the Files tab first'
                  : draftKind === 'person'
                    ? 'e.g. Maya Chen is my design lead'
                    : 'e.g. I prefer short answers without preamble'
              }
              maxLength={500}
              className="min-w-0 flex-1"
            />
            {draftKind === 'site_rule' && (
              <Input
                value={draftScope}
                onChange={(event) => setDraftScope(event.target.value)}
                placeholder="Site, e.g. github.com"
                maxLength={253}
                className="w-44"
                aria-label="Site the rule applies to"
              />
            )}
            <Select
              value={draftKind}
              onValueChange={(value) => setDraftKind(value as MemoryNoteKind)}
            >
              <SelectTrigger className="w-36" aria-label="Kind of new note">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {KINDS.map((kind) => (
                  <SelectItem key={kind.value} value={kind.value}>
                    {kind.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="submit"
              disabled={!draft.trim() || draftNeedsScope || addNote.isPending}
            >
              <Plus className="size-4" />
              Add
            </Button>
          </form>
          {addNote.error && (
            <p className="mt-2 text-destructive text-sm">
              {addNote.error.message}
            </p>
          )}
        </CardContent>
      </Card>

      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search notes"
              className="pl-9"
            />
          </div>
          <Select
            value={kindFilter}
            onValueChange={(value) => setKindFilter(value as KindFilter)}
          >
            <SelectTrigger className="w-36" aria-label="Filter by kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All kinds</SelectItem>
              {KINDS.map((kind) => (
                <SelectItem key={kind.value} value={kind.value}>
                  {kind.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {updateNote.error && (
          <p className="text-destructive text-sm">{updateNote.error.message}</p>
        )}
        {deleteNote.error && (
          <p className="text-destructive text-sm">
            Could not delete the note: {deleteNote.error.message}
          </p>
        )}

        {isLoading ? (
          <p className="text-muted-foreground text-sm">Loading memory…</p>
        ) : notes.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {search || kindFilter !== 'all'
              ? 'No notes match that search.'
              : 'Nothing remembered yet.'}
          </p>
        ) : (
          <div className="divide-y rounded-xl border">
            {notes.map((note) => (
              <div
                key={note.id}
                className="flex flex-wrap items-start gap-3 px-4 py-3"
              >
                <Badge variant="secondary" className="mt-0.5 shrink-0">
                  {kindLabel(note.kind)}
                </Badge>
                <div className="min-w-0 flex-[1_1_7rem]">
                  {editingId === note.id ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        value={editingText}
                        onChange={(event) => setEditingText(event.target.value)}
                        maxLength={500}
                        className="min-w-0 flex-1"
                        autoFocus
                      />
                      <Input
                        value={editingScope}
                        onChange={(event) =>
                          setEditingScope(event.target.value)
                        }
                        placeholder={
                          note.kind === 'site_rule'
                            ? 'Site, e.g. github.com'
                            : 'Site (optional)'
                        }
                        maxLength={253}
                        className="w-40"
                        aria-label="Site the note applies to"
                      />
                      <Button
                        size="sm"
                        onClick={() => saveEdit(note)}
                        disabled={updateNote.isPending}
                      >
                        Save
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setEditingId(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <>
                      <p className="wrap-anywhere text-sm">{note.text}</p>
                      {note.scope && (
                        <Badge
                          variant="outline"
                          className="mt-1 max-w-full gap-1 whitespace-normal font-normal"
                        >
                          <Globe className="size-3 shrink-0" />
                          <span className="wrap-anywhere min-w-0">
                            {note.scope}
                          </span>
                        </Badge>
                      )}
                      <p className="mt-0.5 text-muted-foreground text-xs">
                        {note.source === 'explicit'
                          ? 'Added by you'
                          : 'Learned from a chat'}
                        {note.pinned ? ' · always included' : ''}
                      </p>
                    </>
                  )}
                </div>
                <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center gap-1">
                  <Button
                    size="icon"
                    variant="ghost"
                    title={note.pinned ? 'Unpin note' : 'Always include note'}
                    onClick={() =>
                      updateNote.mutate({
                        id: note.id,
                        patch: { pinned: !note.pinned },
                      })
                    }
                  >
                    {note.pinned ? (
                      <PinOff className="size-4" />
                    ) : (
                      <Pin className="size-4" />
                    )}
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    title="Edit note"
                    onClick={() => startEdit(note)}
                  >
                    <Pencil className="size-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    title="Delete note"
                    onClick={() => deleteNote.mutate(note.id)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {summaries.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Past conversations</CardTitle>
            <CardDescription>
              Summaries used for recall. Deleting the full conversation from
              history removes it from here too.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {summaries.map((summary) => (
              <div key={summary.conversationId} className="space-y-1">
                <p className="text-sm">{summary.summary}</p>
                {summary.topics.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {summary.topics.map((topic) => (
                      <Badge key={topic} variant="outline">
                        {topic}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
