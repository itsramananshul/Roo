/**
 * @license
 * Copyright 2026 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  Brain,
  Download,
  Pin,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react'
import { useDeferredValue, useRef, useState } from 'react'
import { Page } from '@/components/layout/Page'
import { PageHeader } from '@/components/layout/PageHeader'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  exportMemory,
  importMemory,
  type MemoryItem,
  type NewMemory,
  useAddMemory,
  useDeleteMemory,
  useMemory,
  useUpdateMemory,
} from '@/modules/assistant/memory.hooks'

const KINDS = [
  'preference',
  'fact',
  'workflow',
  'project',
  'source',
  'instruction',
  'outcome',
]

function MemoryRow({
  item,
  onDelete,
  onUpdate,
}: {
  item: MemoryItem
  onDelete: () => Promise<void>
  onUpdate: (content: string) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [content, setContent] = useState(item.content)

  return (
    <div className="flex flex-col gap-2 border-border-2 border-b px-5 py-4 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary" className="h-5 px-2 text-[10px]">
          {item.kind}
        </Badge>
        {item.userConfirmed ? (
          <Badge variant="outline" className="h-5 px-2 text-[10px]">
            confirmed
          </Badge>
        ) : (
          <Badge variant="outline" className="h-5 px-2 text-[10px]">
            inferred
          </Badge>
        )}
        {item.pinned ? (
          <Pin aria-hidden className="size-3 text-primary" />
        ) : null}
        <span className="text-[11px] text-ink-2">{item.source}</span>
        <div className="ml-auto flex items-center gap-1">
          {editing ? (
            <>
              <Button
                size="xs"
                onClick={() =>
                  void onUpdate(content).then(() => setEditing(false))
                }
              >
                Save
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setEditing(false)}
              >
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setEditing(true)}
              >
                Edit
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Delete memory"
                className="text-destructive"
                onClick={() => void onDelete()}
              >
                <Trash2 aria-hidden />
              </Button>
            </>
          )}
        </div>
      </div>
      {editing ? (
        <Textarea
          value={content}
          onChange={(event) => setContent(event.target.value)}
          rows={2}
        />
      ) : (
        <p className="text-[14px] text-ink">{item.content}</p>
      )}
    </div>
  )
}

export function Memory() {
  const [search, setSearch] = useState('')
  const deferred = useDeferredValue(search)
  const memory = useMemory(deferred)
  const addMemory = useAddMemory()
  const updateMemory = useUpdateMemory()
  const deleteMemory = useDeleteMemory()
  const [content, setContent] = useState('')
  const [kind, setKind] = useState('preference')
  const [error, setError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const save = async () => {
    if (!content.trim()) return
    setError(null)
    try {
      await addMemory.mutateAsync({
        content: content.trim(),
        kind,
        source: 'manual',
      })
      setContent('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <Page>
      <PageHeader
        title="Memory"
        lede="Things the assistant remembers about you. Stored locally, never uploaded wholesale, and fully editable."
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={async () => {
                const items = await exportMemory()
                const blob = new Blob([JSON.stringify({ items }, null, 2)], {
                  type: 'application/json',
                })
                const url = URL.createObjectURL(blob)
                const link = document.createElement('a')
                link.href = url
                link.download = 'browseros-memory.json'
                link.click()
                URL.revokeObjectURL(url)
              }}
            >
              <Download aria-hidden />
              Export
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileRef.current?.click()}
            >
              <Upload aria-hidden />
              Import
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json"
              className="hidden"
              onChange={async (event) => {
                const file = event.target.files?.[0]
                if (!file) return
                try {
                  const parsed = JSON.parse(await file.text()) as {
                    items?: NewMemory[]
                  }
                  const items = (parsed.items ?? []).map((item) => ({
                    kind: item.kind,
                    content: item.content,
                    source: item.source ?? 'import',
                    userConfirmed: item.userConfirmed ?? false,
                    pinned: item.pinned ?? false,
                  }))
                  await importMemory(items)
                  await memory.refetch()
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err))
                } finally {
                  event.target.value = ''
                }
              }}
            />
          </div>
        }
      />

      <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
        <div className="flex items-center gap-2">
          <Brain aria-hidden className="size-4 text-primary" />
          <p className="font-semibold text-[14px]">Add a memory</p>
        </div>
        <Textarea
          value={content}
          onChange={(event) => setContent(event.target.value)}
          placeholder="For example: I prefer concise answers and always want prices in AUD."
          rows={2}
        />
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Memory kind"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
            className="h-9 rounded-md border border-border bg-background px-2 text-sm"
          >
            {KINDS.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            onClick={() => void save()}
            disabled={!content.trim() || addMemory.isPending}
          >
            <Plus aria-hidden />
            Save memory
          </Button>
          {error ? (
            <span className="text-destructive text-xs">{error}</span>
          ) : null}
        </div>
      </section>

      <div className="relative">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-ink-2"
        />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search memories"
          className="h-9 pl-9"
        />
      </div>

      <section className="overflow-hidden rounded-lg border border-border bg-card">
        {memory.isLoading ? (
          <p className="px-5 py-6 text-ink-2 text-sm">Loading memory…</p>
        ) : (memory.data ?? []).length === 0 ? (
          <p className="px-5 py-6 text-ink-2 text-sm">
            {deferred
              ? 'No memories match that search.'
              : 'Nothing saved yet. Tell the assistant to remember something, or add it here.'}
          </p>
        ) : (
          (memory.data ?? []).map((item) => (
            <MemoryRow
              key={item.id}
              item={item}
              onDelete={async () => {
                await deleteMemory.mutateAsync(item.id)
              }}
              onUpdate={async (next) => {
                await updateMemory.mutateAsync({ id: item.id, content: next })
              }}
            />
          ))
        )}
      </section>
    </Page>
  )
}
