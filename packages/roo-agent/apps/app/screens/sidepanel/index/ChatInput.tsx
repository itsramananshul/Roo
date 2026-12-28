import {
  ArrowUp,
  CornerDownLeft,
  FileText,
  Paperclip,
  SquareStop,
  X,
} from 'lucide-react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { TabPickerPopover } from '@/components/elements/tab-picker-popover'
import { handleClipboardPaste } from '@/lib/clipboard-paste'
import { cn } from '@/lib/utils'
import { PointAtButton } from './PointAtButton'
import { VoiceInputButton } from './VoiceInputButton'

interface MentionState {
  isOpen: boolean
  filterText: string
  startPosition: number
}

export interface PendingAttachment {
  id: string
  name: string
  mediaType: string
  size: number
  /** Data URL for an image thumbnail; absent for documents. */
  previewUrl?: string
}

/** What the file picker offers; validation itself lives in lib/attachments. */
const ATTACH_ACCEPT =
  'image/*,.pdf,.docx,.xlsx,.pptx,.csv,.tsv,.md,.markdown,.txt,.json,.html,.htm,.xml,.yaml,.yml,.heic,text/*'

interface ChatInputProps {
  /** The chat this composer writes to, or null while one is being opened. */
  chatId: string | null
  input: string
  status: 'streaming' | 'submitted' | 'ready' | 'error'
  onInputChange: (value: string) => void
  onSubmit: (e: FormEvent) => void
  /**
   * While the agent works: sends the typed text and interrupts the current
   * turn, instead of queueing it for the agent's next step like Send does.
   */
  onSteerNow?: () => void
  onStop: () => void
  sendDisabled?: boolean
  selectedTabs: chrome.tabs.Tab[]
  onToggleTab: (tab: chrome.tabs.Tab) => void
  onTabMentionOpenChange?: (isOpen: boolean) => void
  attachments?: PendingAttachment[]
  onAddFiles?: (files: File[]) => unknown
  onRemoveAttachment?: (id: string) => void
  /** Existing attachment error display (toast in the side panel). */
  onAttachmentError?: (message: string) => void
  /** Pills shown in the bottom row, left of the send button. */
  toolbar?: ReactNode
  /** Extra icon controls shown beside the attach, point and voice icons. */
  inlineTools?: ReactNode
}

export interface ChatInputHandle {
  openTabMention: () => void
  closeTabMention: () => void
  toggleTabMention: () => void
  focus: () => void
  /** Puts text in front of what is in the box, up to the last key pressed. */
  prepend: (text: string) => void
}

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(
  (
    {
      chatId,
      input,
      status,
      onInputChange,
      onSubmit: onSubmitProp,
      onSteerNow,
      onStop,
      sendDisabled,
      selectedTabs,
      onToggleTab,
      onTabMentionOpenChange,
      attachments = [],
      onAddFiles,
      onRemoveAttachment,
      onAttachmentError,
      toolbar,
      inlineTools,
    },
    ref,
  ) => {
    const textareaRef = useRef<HTMLTextAreaElement>(null)
    const fileInputRef = useRef<HTMLInputElement>(null)
    const [isDragging, setIsDragging] = useState(false)
    const [pastingCount, setPastingCount] = useState(0)
    const pasteCountRef = useRef(0)
    /** Pastes whose pictures are still loading from a website. */
    const [loadingPastes, setLoadingPastes] = useState(0)
    const [activeTabOption, setActiveTabOption] = useState<string | undefined>(
      undefined,
    )
    const [mentionState, setMentionState] = useState<MentionState>({
      isOpen: false,
      filterText: '',
      startPosition: 0,
    })

    const inputRef = useRef(input)
    const mentionStateRef = useRef(mentionState)
    /** A tab was picked in the open mention, so its `@…` is not message text. */
    const pickedInMentionRef = useRef(false)

    // Leave what the user types in the textarea's own hands so the browser's
    // undo history still restores it. Only write text that came from code.
    useLayoutEffect(() => {
      const textarea = textareaRef.current
      if (!textarea) return
      if (textarea.value !== input) {
        textarea.value = input
      } else if (inputRef.current !== input) {
        // An untouched box took it from its default, with the caret in front.
        textarea.setSelectionRange?.(input.length, input.length)
      }
    }, [input])

    // Not in a passive effect: one that runs after the next key would put the
    // text before that key back here.
    useLayoutEffect(() => {
      inputRef.current = input
      mentionStateRef.current = mentionState
    })

    useEffect(() => {
      pickedInMentionRef.current = false
      onTabMentionOpenChange?.(mentionState.isOpen)
    }, [mentionState.isOpen, onTabMentionOpenChange])

    const closeMention = useCallback(() => {
      const state = mentionStateRef.current
      if (!state.isOpen) return
      const mentionEnd = state.startPosition + 1 + state.filterText.length
      const nextMentionState = {
        isOpen: false,
        filterText: '',
        startPosition: 0,
      }
      mentionStateRef.current = nextMentionState
      setMentionState(nextMentionState)

      requestAnimationFrame(() => {
        textareaRef.current?.focus()
        const end = Math.min(mentionEnd, inputRef.current.length)
        textareaRef.current?.setSelectionRange?.(end, end)
      })
    }, [])

    const openMentionAtCursor = useCallback(() => {
      const textarea = textareaRef.current
      if (!textarea) return

      textarea.focus()
      if (mentionStateRef.current.isOpen) return

      const currentInput = inputRef.current
      const cursorPosition = textarea.selectionStart ?? currentInput.length
      const beforeCursor = currentInput.slice(0, cursorPosition)
      const afterCursor = currentInput.slice(cursorPosition)

      const nextInput = `${beforeCursor}@${afterCursor}`
      inputRef.current = nextInput
      onInputChange(nextInput)
      const nextMentionState = {
        isOpen: true,
        filterText: '',
        startPosition: cursorPosition,
      }
      mentionStateRef.current = nextMentionState
      setMentionState(nextMentionState)

      requestAnimationFrame(() => {
        textarea.focus()
        const newPosition = cursorPosition + 1
        textarea.setSelectionRange?.(newPosition, newPosition)
      })
    }, [onInputChange])

    const toggleMentionAtCursor = useCallback(() => {
      if (mentionStateRef.current.isOpen) {
        closeMention()
        return
      }
      openMentionAtCursor()
    }, [closeMention, openMentionAtCursor])

    // Straight into the box: a key pressed before the next render would
    // otherwise replace the text with what the box still holds.
    const prepend = useCallback(
      (text: string) => {
        const textarea = textareaRef.current
        if (!textarea) return
        const start = text.length + textarea.selectionStart
        const end = text.length + textarea.selectionEnd
        const nextInput = text + textarea.value
        textarea.value = nextInput
        textarea.setSelectionRange?.(start, end)
        if (mentionStateRef.current.isOpen) {
          const { startPosition } = mentionStateRef.current
          const nextMentionState = {
            ...mentionStateRef.current,
            startPosition: text.length + startPosition,
          }
          mentionStateRef.current = nextMentionState
          setMentionState(nextMentionState)
        }
        inputRef.current = nextInput
        onInputChange(nextInput)
      },
      [onInputChange],
    )

    useImperativeHandle(
      ref,
      () => ({
        openTabMention: openMentionAtCursor,
        closeTabMention: closeMention,
        toggleTabMention: toggleMentionAtCursor,
        focus: () => textareaRef.current?.focus(),
        prepend,
      }),
      [closeMention, openMentionAtCursor, toggleMentionAtCursor, prepend],
    )

    const isBusy = status !== 'ready' && status !== 'error'
    const isPastingPictures = pastingCount > 0
    // While a turn is running the composer stays live: text is sent to the run
    // as a steering instruction, not held back until the user stops it.
    const canSteer = isBusy && input.trim().length > 0 && !isPastingPictures
    const isSubmitDisabled =
      sendDisabled || isPastingPictures || (isBusy && !canSteer)

    const handleSubmit = (e: FormEvent) => {
      if (mentionStateRef.current.isOpen) closeMention()
      if (isSubmitDisabled) {
        e.preventDefault()
        return
      }
      onSubmitProp(e)
    }

    const handleInputChange = (value: string) => {
      const textarea = textareaRef.current
      const cursorPosition = textarea?.selectionStart ?? value.length

      const state = mentionStateRef.current

      if (state.isOpen) {
        // Only up to the caret: the text after it was there already.
        const typed = value.slice(state.startPosition + 1, cursorPosition)
        const spaceIndex = typed.search(/\s/)
        const filterText =
          spaceIndex === -1 ? typed : typed.slice(0, spaceIndex)
        // A word without a pick is an ordinary @ in a sentence. After a pick a
        // space may still lead to more picks, but the next word is the message.
        const wroteOn = pickedInMentionRef.current
          ? /\s\S/.test(typed)
          : /\s/.test(typed)
        const startsNextMention = wroteOn && /\s@$/.test(typed)

        if (startsNextMention) {
          pickedInMentionRef.current = false
          const nextMentionState = {
            isOpen: true,
            filterText: '',
            startPosition: cursorPosition - 1,
          }
          mentionStateRef.current = nextMentionState
          setMentionState(nextMentionState)
        } else if (
          cursorPosition <= state.startPosition ||
          value[state.startPosition] !== '@' ||
          wroteOn
        ) {
          const nextMentionState = {
            isOpen: false,
            filterText: '',
            startPosition: 0,
          }
          mentionStateRef.current = nextMentionState
          setMentionState(nextMentionState)
        } else {
          const nextMentionState = { ...state, filterText }
          mentionStateRef.current = nextMentionState
          setMentionState(nextMentionState)
        }
      } else {
        const charBeforeCursor = value[cursorPosition - 1]
        const textBeforeAt = value.slice(0, cursorPosition - 1)
        const isAtWordBoundary = /(?:^|[\s\n])$/.test(textBeforeAt)

        if (charBeforeCursor === '@' && isAtWordBoundary) {
          const nextMentionState = {
            isOpen: true,
            filterText: '',
            startPosition: cursorPosition - 1,
          }
          mentionStateRef.current = nextMentionState
          setMentionState(nextMentionState)
        }
      }

      inputRef.current = value
      onInputChange(value)
    }

    const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (mentionStateRef.current.isOpen) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') return
        if (e.key === 'Escape') {
          closeMention()
          return
        }
        if (e.key === 'Tab') {
          e.preventDefault()
          closeMention()
          return
        }
      }

      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.nativeEvent.isComposing
      ) {
        e.preventDefault()
        if (mentionStateRef.current.isOpen) closeMention()
        if (input.trim() && !isSubmitDisabled) {
          e.currentTarget.form?.requestSubmit()
        }
      }
    }

    useEffect(() => {
      if (!mentionState.isOpen) return

      const handleClickOutside = (e: MouseEvent) => {
        const target = e.target as HTMLElement
        if (target.closest('[data-tab-mention-trigger]')) return
        if (
          !textareaRef.current?.contains(target) &&
          !target.closest('[data-slot="popover-content"]')
        ) {
          closeMention()
        }
      }

      document.addEventListener('mousedown', handleClickOutside)
      return () => document.removeEventListener('mousedown', handleClickOutside)
    }, [mentionState.isOpen, closeMention])

    const canAttach = !isBusy && !sendDisabled && Boolean(onAddFiles)

    // Size, type and count limits are enforced by the owner's staging step,
    // which can tell the user why a file was refused.
    const addFiles = (files: FileList | File[] | null) => {
      if (!files || !onAddFiles) return
      const list = Array.from(files)
      if (list.length > 0) return onAddFiles(list)
    }

    const sayWhyNotAttached = () => {
      onAttachmentError?.(
        !onAddFiles
          ? 'Files can’t be attached in the full-page chat yet.'
          : isBusy
            ? 'Attach files after Roo finishes this reply.'
            : 'Files can’t be attached right now.',
      )
    }

    const renderSendButton = () => {
      if (isBusy) {
        return (
          <div className="flex items-center gap-1">
            {onSteerNow && (
              <button
                type="button"
                onClick={() => {
                  // Same rule as Send: an open tab mention is closed first.
                  if (mentionStateRef.current.isOpen) {
                    closeMention()
                    return
                  }
                  if (canSteer && !sendDisabled) onSteerNow()
                }}
                disabled={!canSteer || sendDisabled}
                title="Interrupt and send now"
                className="cursor-pointer rounded-full p-2 text-[var(--accent-orange)] transition-colors duration-200 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
              >
                <CornerDownLeft className="h-3.5 w-3.5" />
                <span className="sr-only">Steer now</span>
              </button>
            )}
            <button
              type="submit"
              disabled={!canSteer || sendDisabled}
              title="Send without stopping the run"
              className="grid size-9 cursor-pointer place-items-center rounded-full bg-gradient-to-br from-[#3f48ee] to-[#38b4fb] text-white shadow-[0_6px_18px_rgba(52,102,246,0.4)] transition-opacity duration-200 hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 dark:shadow-none"
            >
              <ArrowUp className="h-4 w-4" />
              <span className="sr-only">Send to the running agent</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onStop()
                textareaRef.current?.focus()
              }}
              className="cursor-pointer rounded-full bg-red-600 p-2 text-white shadow-sm transition-all duration-200 hover:bg-red-900"
            >
              <SquareStop className="h-3.5 w-3.5" />
              <span className="sr-only">Stop</span>
            </button>
          </div>
        )
      }

      return (
        <button
          type="submit"
          disabled={isSubmitDisabled || !input.trim()}
          className="grid size-9 cursor-pointer place-items-center rounded-full bg-gradient-to-br from-[#3f48ee] to-[#38b4fb] text-white shadow-[0_6px_18px_rgba(52,102,246,0.4)] transition-opacity duration-200 hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 dark:shadow-none"
        >
          <ArrowUp className="h-4 w-4" />
          <span className="sr-only">Send</span>
        </button>
      )
    }

    return (
      // The composer is also a drop target for files.
      <section
        aria-label="Message composer"
        className={cn(
          'w-full rounded-2xl transition-colors',
          isDragging && 'ring-2 ring-[var(--accent-orange)]/50',
        )}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return
          // Without this the browser opens the file and no drop arrives.
          event.preventDefault()
          if (canAttach) setIsDragging(true)
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(event) => {
          const files = Array.from(event.dataTransfer?.files ?? [])
          const types = Array.from(event.dataTransfer?.types ?? [])
          setIsDragging(false)
          const textDrop =
            event.target === textareaRef.current &&
            types.includes('text/plain') &&
            !types.includes('text/uri-list')
          if (files.length > 0 || !textDrop) event.preventDefault()
          if (files.length === 0) return
          if (canAttach) addFiles(files)
          else sayWhyNotAttached()
        }}
      >
        {(attachments.length > 0 || isDragging || loadingPastes > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 px-1 pb-1.5">
            {attachments.map((attachment) => (
              <span
                key={attachment.id}
                className="inline-flex max-w-56 items-center gap-1 rounded-full border border-border/60 bg-muted/60 py-0.5 pr-1 pl-2.5 text-[11px]"
                title={`${attachment.name} · ${formatBytes(attachment.size)}`}
              >
                {attachment.previewUrl ? (
                  <img
                    src={attachment.previewUrl}
                    alt=""
                    className="-ml-1.5 size-4 shrink-0 rounded-sm object-cover"
                  />
                ) : (
                  <FileText className="-ml-1 size-3 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{attachment.name}</span>
                <button
                  type="button"
                  onClick={() => onRemoveAttachment?.(attachment.id)}
                  className="cursor-pointer rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                  title="Remove attachment"
                >
                  <X className="h-3 w-3" />
                  <span className="sr-only">Remove {attachment.name}</span>
                </button>
              </span>
            ))}
            {loadingPastes > 0 && (
              <output className="text-[11px] text-muted-foreground">
                Loading pictures…
              </output>
            )}
            {isDragging && (
              <span className="text-[11px] text-muted-foreground">
                Drop to attach
              </span>
            )}
          </div>
        )}
        <form onSubmit={handleSubmit} className="relative flex w-full flex-col">
          <TabPickerPopover
            variant="mention"
            isOpen={mentionState.isOpen}
            filterText={mentionState.filterText}
            selectedTabs={selectedTabs}
            onToggleTab={(tab) => {
              pickedInMentionRef.current = true
              onToggleTab(tab)
            }}
            onClose={closeMention}
            anchorRef={textareaRef}
            onActiveOptionChange={setActiveTabOption}
          />
          {/* Text on top; quiet input tools sit at its top right. These
              wrappers are not positioned, so the voice status bubble still
              anchors to the form. */}
          <div className="flex flex-wrap items-start gap-1">
            <textarea
              ref={textareaRef}
              className="field-sizing-content wrap-anywhere max-h-60 min-h-[44px] min-w-[8rem] flex-1 resize-none overflow-hidden border-0 bg-transparent py-2 pr-1 pl-1 text-[15px] outline-none placeholder:text-muted-foreground/80"
              // Has to follow the text: with a fixed default, undo takes back
              // whole passages and redo can lose what was typed last.
              defaultValue={input}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={(event) => {
                const result = handleClipboardPaste(event.clipboardData, {
                  canAttach,
                  existingAttachmentCount: attachments.length,
                  attach: (files) => addFiles(files),
                  onError: onAttachmentError,
                  onAttachDisabled: sayWhyNotAttached,
                })
                if (result.preventDefault) event.preventDefault()
                if (result.pending) {
                  pasteCountRef.current += 1
                  setPastingCount(pasteCountRef.current)
                  const { loadingPictures } = result
                  if (loadingPictures) setLoadingPastes((count) => count + 1)
                  void result.done.finally(() => {
                    pasteCountRef.current -= 1
                    setPastingCount(pasteCountRef.current)
                    if (loadingPictures) setLoadingPastes((count) => count - 1)
                  })
                }
              }}
              placeholder="Ask Roo anything…"
              rows={1}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={mentionState.isOpen}
              aria-controls={
                mentionState.isOpen ? 'tab-picker-options' : undefined
              }
              aria-activedescendant={
                mentionState.isOpen ? activeTabOption : undefined
              }
            />
            <div className="ml-auto flex shrink-0 items-center gap-0.5 pt-1">
              {onAddFiles && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    hidden
                    accept={ATTACH_ACCEPT}
                    onChange={(event) => {
                      addFiles(event.target.files)
                      event.target.value = ''
                    }}
                  />
                  <button
                    type="button"
                    disabled={!canAttach}
                    onClick={() => fileInputRef.current?.click()}
                    title={
                      canAttach
                        ? 'Attach files: images, PDF, Word, Excel, PowerPoint, CSV, Markdown, text, JSON, HTML'
                        : 'Attach files before sending'
                    }
                    className="shrink-0 cursor-pointer rounded-full p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Paperclip className="h-4 w-4" />
                    <span className="sr-only">Attach files</span>
                  </button>
                </>
              )}
              {onAddFiles && (
                <PointAtButton
                  input={input}
                  onInputChange={onInputChange}
                  onAddFiles={onAddFiles}
                  disabled={!canAttach}
                />
              )}
              <VoiceInputButton
                input={input}
                onInputChange={onInputChange}
                chatId={chatId}
                disabled={sendDisabled}
              />
              {inlineTools}
            </div>
          </div>
          <div className="flex items-center gap-2 pt-1">
            {/* At high zoom each option would take a line of its own and hide
                the chat, so there they share one line that scrolls. */}
            <div
              data-composer-options
              className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 max-[280px]:flex-nowrap max-[280px]:overflow-x-auto max-[280px]:py-1 max-[280px]:*:shrink-0 max-[280px]:[scrollbar-width:thin]"
            >
              {toolbar}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {renderSendButton()}
            </div>
          </div>
        </form>
      </section>
    )
  },
)

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

ChatInput.displayName = 'ChatInput'
