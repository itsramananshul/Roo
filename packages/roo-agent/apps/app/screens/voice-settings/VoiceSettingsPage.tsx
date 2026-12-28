import { zodResolver } from '@hookform/resolvers/zod'
import { AlertTriangle, CheckCircle2, Loader2, Mic } from 'lucide-react'
import { type FC, type FormEvent, useEffect, useState } from 'react'
import { useForm } from 'react-hook-form'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { z } from 'zod/v3'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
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
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Dictations } from '@/lib/voice/dictations'
import { openMicSiteSettings } from '@/lib/voice/micPermission'
import {
  sameShortcut,
  shortcutWarning,
  type VoiceShortcut,
  voiceShortcutPresets,
} from '@/lib/voice/shortcut'
import type { LocalTranscriptionStatus } from '@/lib/voice/transcriptionClient'
import {
  type ConcreteVoiceEngine,
  isMacPlatform,
  localEngineLabel,
  resolveVoiceEngine,
  type VoiceSettings,
} from '@/lib/voice/voiceSettings'
import { VoiceInputButton } from '@/screens/sidepanel/index/VoiceInputButton'
import { ShortcutKeys, ShortcutRecorder } from './ShortcutRecorder'
import {
  useBrowserSpeechStatus,
  useLocalTranscriptionStatus,
  useMicPermission,
  usePrepareLocalTranscription,
  useTranscriptionProviders,
  useVoiceSettings,
} from './voice-settings.hooks'

const AUTO_PROVIDER = '__auto__'

/**
 * Settings → Voice: which engine transcribes, the microphone grant, the
 * hold-to-talk shortcut, auto-send, and a place to try it all out.
 *
 * @public
 */
export const VoiceSettingsPage: FC = () => {
  const { settings, loaded, update } = useVoiceSettings()
  const isMac = navigator.platform.toUpperCase().includes('MAC')
  const [recordingShortcut, setRecordingShortcut] = useState(false)

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div>
        <h1 className="font-semibold text-2xl">Voice input</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          Speak your prompts instead of typing them. Click the mic in the chat
          box to dictate, or hold the mic (or your shortcut) to talk and let go
          to insert the text.
        </p>
      </div>

      <EngineCard settings={settings} update={update} />
      <MicrophoneCard />

      <Card>
        <CardHeader>
          <CardTitle>Hold-to-talk shortcut</CardTitle>
          <CardDescription>
            Hold the keys to record, let go to stop. Works while the Roo side
            panel or a web page has focus.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="font-medium text-sm">Shortcut</p>
              {loaded && (
                <ShortcutKeys keys={settings.shortcut} isMac={isMac} />
              )}
            </div>
            <Switch
              checked={settings.shortcutEnabled}
              onCheckedChange={(shortcutEnabled) => update({ shortcutEnabled })}
              aria-label="Enable the hold-to-talk shortcut"
            />
          </div>

          {shortcutWarning(settings.shortcut, isMac) && (
            <p className="flex gap-2 text-amber-600 text-sm dark:text-amber-500">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              {shortcutWarning(settings.shortcut, isMac)}
            </p>
          )}

          <div className="space-y-2">
            <p className="text-muted-foreground text-sm">Pick one:</p>
            <div className="space-y-2">
              {voiceShortcutPresets(isMac).map((preset) => {
                const selected = sameShortcut(preset.keys, settings.shortcut)
                return (
                  <button
                    key={preset.keys.join('+')}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => update({ shortcut: preset.keys })}
                    className={`flex w-full items-start gap-3 rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60 ${selected ? 'border-[var(--accent-orange)] bg-muted/40' : ''}`}
                  >
                    <span className="shrink-0 whitespace-nowrap">
                      <ShortcutKeys keys={preset.keys} isMac={isMac} />
                    </span>
                    <span className="text-muted-foreground">{preset.note}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-muted-foreground text-sm">
              Or record your own: press the button, hold your keys, let go.
            </p>
            <ShortcutRecorder
              isMac={isMac}
              recording={recordingShortcut}
              setRecording={setRecordingShortcut}
              onRecorded={(shortcut: VoiceShortcut) => {
                update({ shortcut })
                toast.success('Shortcut saved')
              }}
            />
          </div>

          {isMac && (
            <Alert>
              <AlertTriangle className="size-4" />
              <AlertTitle>Why not Fn + Control?</AlertTitle>
              <AlertDescription>
                <p>
                  macOS handles the Fn (🌐) key inside the keyboard driver, and
                  Chrome never receives a key press for it, so no extension can
                  use Fn in a shortcut. Pressing Fn while recording captures
                  only the other keys. Right Option alone is the closest one-key
                  equivalent.
                </p>
              </AlertDescription>
            </Alert>
          )}
          <p className="text-muted-foreground text-xs">
            On web pages the shortcut comes from a script Roo adds to each page.
            Chrome doesn’t run it on chrome:// pages, the New Tab page, the
            Chrome Web Store or PDFs, and tabs opened before Roo was installed
            or updated need a reload. There, click into the Roo side panel and
            hold the shortcut, or hold the mic button. If the side panel is
            closed, holding the shortcut on a page opens it; keep holding, or
            press again once it has opened.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Sending</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-medium text-sm">Send when I let go</p>
              <p className="text-muted-foreground text-sm">
                After a hold (key or mic button), send the message as soon as
                the transcript is in. Click-to-dictate never sends on its own.
              </p>
            </div>
            <Switch
              checked={settings.autoSend}
              onCheckedChange={(autoSend) => update({ autoSend })}
              aria-label="Send when I let go"
            />
          </div>
        </CardContent>
      </Card>

      <TryItCard hotkeyEnabled={!recordingShortcut} />
    </div>
  )
}

function engineLabels(isMac: boolean): Record<ConcreteVoiceEngine, string> {
  return {
    local: localEngineLabel(isMac),
    provider: 'My AI provider',
    whisper: 'Whisper (local)',
    browser: 'Browser (experimental)',
  }
}

const EngineCard: FC<{
  settings: VoiceSettings
  update: (patch: Partial<VoiceSettings>) => void
}> = ({ settings, update }) => {
  const language = settings.language || navigator.language
  const local = useLocalTranscriptionStatus(language)
  const appleAvailable = local.data?.apple.available
  const whisperAvailable = local.data?.whisper.available === true
  const engine = resolveVoiceEngine(settings.engine, appleAvailable)
  const isMac = isMacPlatform()
  const ENGINE_LABELS = engineLabels(isMac)

  return (
    <Card>
      <CardHeader>
        <CardTitle>Speech engine</CardTitle>
        <CardDescription>What turns your voice into text.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-2">
          <Select
            value={engine}
            onValueChange={(next) =>
              update({ engine: next as ConcreteVoiceEngine })
            }
          >
            <SelectTrigger
              className="w-full sm:w-96"
              aria-label="Speech engine"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="local">
                {ENGINE_LABELS.local}
                {appleAvailable === false ? ' (unavailable)' : ''}
              </SelectItem>
              <SelectItem value="provider">{ENGINE_LABELS.provider}</SelectItem>
              {/* Off a Mac, the on-device engine already is whisper.cpp. */}
              {((isMac && whisperAvailable) || engine === 'whisper') && (
                <SelectItem value="whisper">{ENGINE_LABELS.whisper}</SelectItem>
              )}
              <SelectItem value="browser">{ENGINE_LABELS.browser}</SelectItem>
            </SelectContent>
          </Select>
          {settings.engine === 'auto' && local.data && (
            <p className="text-muted-foreground text-xs">
              Chosen automatically:{' '}
              {appleAvailable
                ? `this ${isMac ? 'Mac' : 'PC'} can transcribe on its own.`
                : 'on-device transcription isn’t available here, so your AI provider is used.'}
            </p>
          )}
          {/* Without the server, the provider settings below show the error. */}
          {settings.engine === 'auto' && !local.data && local.error && (
            <p className="text-muted-foreground text-xs">
              Roo couldn’t check on-device transcription, so your AI provider is
              used.
            </p>
          )}
        </div>
        {engine === 'local' ? (
          <LocalEngineSettings
            settings={settings}
            update={update}
            status={local}
          />
        ) : engine === 'whisper' ? (
          <WhisperEngineSettings
            settings={settings}
            update={update}
            status={local}
          />
        ) : engine === 'provider' ? (
          <ProviderEngineSettings settings={settings} update={update} />
        ) : (
          <BrowserEngineStatus settings={settings} />
        )}
      </CardContent>
    </Card>
  )
}

type LocalStatusQuery = ReturnType<typeof useLocalTranscriptionStatus>

const MODEL_STATUS_LABELS: Record<string, string> = {
  installed: 'installed',
  'not-installed': 'not downloaded',
  downloading: 'downloading…',
  unsupported: 'not available for this language',
  unknown: 'unknown',
}

const PERMISSION_LABELS: Record<string, string> = {
  authorized: 'allowed',
  denied: 'denied',
  restricted: 'restricted by a profile',
  'not-determined': 'not asked yet',
  unknown: 'unknown',
}

const LocalEngineSettings: FC<{
  settings: VoiceSettings
  update: (patch: Partial<VoiceSettings>) => void
  status: LocalStatusQuery
}> = ({ settings, update, status }) => {
  const language = settings.language || navigator.language

  if (status.isLoading) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground text-sm">
        <Loader2 className="size-4 animate-spin" /> Checking this computer…
      </p>
    )
  }
  if (status.error || !status.data) {
    return (
      <p className="text-destructive text-sm">
        Couldn’t reach Roo’s local server:{' '}
        {status.error?.message ?? 'no answer'}
      </p>
    )
  }

  const apple = status.data.apple
  if (!apple.available) {
    return (
      <div className="space-y-3">
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertTitle>On-device transcription isn’t available</AlertTitle>
          <AlertDescription>
            <p>{apple.reason ?? 'This computer reported no speech engine.'}</p>
          </AlertDescription>
        </Alert>
        <LanguageForm settings={settings} update={update} />
      </div>
    )
  }

  if (apple.engine === 'whisper') {
    return (
      <div className="space-y-4 text-sm">
        <p className="flex items-center gap-2 text-green-600 dark:text-green-500">
          <CheckCircle2 className="size-4 shrink-0" />
          Transcribes on this PC with Whisper (whisper.cpp, built into Roo).
          Your voice never leaves the computer and nothing is billed.
        </p>
        <LanguageForm settings={settings} update={update} />
      </div>
    )
  }

  return (
    <div className="space-y-4 text-sm">
      <p className="flex items-center gap-2 text-green-600 dark:text-green-500">
        <CheckCircle2 className="size-4 shrink-0" />
        Transcribes on this Mac with{' '}
        {apple.engine === 'sf-speech'
          ? 'Apple Speech (on-device dictation)'
          : 'Apple SpeechAnalyzer'}
        . Your voice never leaves the computer and nothing is billed.
      </p>
      <SpeechModelRow apple={apple} language={language} />
      <SpeechPermissionRow permission={apple.permission} />
      <LanguageForm settings={settings} update={update} />
    </div>
  )
}

type AppleStatus = LocalTranscriptionStatus['apple']

/** The language model's state, with the one action that moves it forward. */
const SpeechModelRow: FC<{ apple: AppleStatus; language: string }> = ({
  apple,
  language,
}) => {
  const prepare = usePrepareLocalTranscription(language)
  const download = apple.download
  const downloading =
    download.state === 'downloading' || apple.modelStatus === 'downloading'
  const percent =
    typeof download.fraction === 'number'
      ? Math.round(download.fraction * 100)
      : null
  const onDisk = apple.installedLocales.includes(apple.locale ?? '')
  const canPrepare =
    !downloading &&
    (apple.modelStatus === 'not-installed' || download.state === 'failed')

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <span>Speech model for {apple.locale ?? language}:</span>
        <Badge variant="outline">
          {downloading
            ? `downloading${percent !== null ? ` ${percent}%` : '…'}`
            : (MODEL_STATUS_LABELS[apple.modelStatus] ?? apple.modelStatus)}
        </Badge>
        {canPrepare && (
          <Button
            size="sm"
            variant="outline"
            disabled={prepare.isPending}
            onClick={() => prepare.mutate()}
          >
            {prepare.isPending && <Loader2 className="size-4 animate-spin" />}
            {download.state === 'failed'
              ? 'Retry download'
              : onDisk
                ? 'Enable speech model'
                : 'Download speech model'}
          </Button>
        )}
        {downloading && <Loader2 className="size-4 animate-spin" />}
      </div>
      {apple.modelStatus === 'not-installed' && !downloading && (
        <p className="text-muted-foreground text-xs">
          {onDisk
            ? 'macOS already has this model; Roo reserves it once (no download).'
            : 'A one-time download from Apple, managed by macOS. After that, transcription works offline.'}
        </p>
      )}
      {download.state === 'failed' && (
        <p className="text-destructive">{download.error}</p>
      )}
      {prepare.error && (
        <p className="text-destructive">{prepare.error.message}</p>
      )}
    </div>
  )
}

/** Speech Recognition (TCC): only the SFSpeechRecognizer engine needs it. */
const SpeechPermissionRow: FC<{ permission: AppleStatus['permission'] }> = ({
  permission,
}) => {
  const problem =
    permission.required &&
    (permission.status === 'denied' || permission.status === 'restricted')
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <span>Speech Recognition permission:</span>
        {permission.required ? (
          <Badge variant={problem ? 'destructive' : 'outline'}>
            {PERMISSION_LABELS[permission.status] ?? permission.status}
          </Badge>
        ) : (
          <span className="text-muted-foreground">
            not needed (SpeechAnalyzer doesn’t use it)
          </span>
        )}
      </div>
      {problem && (
        <p className="text-muted-foreground">
          Open System Settings → Privacy & Security → Speech Recognition and
          turn on Roo, then come back.
        </p>
      )}
      {permission.required && permission.status === 'not-determined' && (
        <p className="text-muted-foreground">
          macOS asks for it the first time you dictate.
        </p>
      )}
    </div>
  )
}

const WhisperEngineSettings: FC<{
  settings: VoiceSettings
  update: (patch: Partial<VoiceSettings>) => void
  status: LocalStatusQuery
}> = ({ settings, update, status }) => {
  const whisper = status.data?.whisper
  return (
    <div className="space-y-4 text-sm">
      {whisper?.available ? (
        <p className="flex items-center gap-2 text-green-600 dark:text-green-500">
          <CheckCircle2 className="size-4 shrink-0" />
          whisper.cpp found. Transcribes on this computer, no network.
        </p>
      ) : (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertTitle>whisper.cpp isn’t ready</AlertTitle>
          <AlertDescription>
            <p>{whisper?.reason ?? 'Checking…'}</p>
          </AlertDescription>
        </Alert>
      )}
      {whisper?.binary && (
        <p className="text-muted-foreground text-xs">
          Program: <code>{whisper.binary}</code>
          {whisper.model && (
            <>
              <br />
              Model: <code>{whisper.model}</code>
            </>
          )}
        </p>
      )}
      <LanguageForm settings={settings} update={update} />
    </div>
  )
}

const languageFormSchema = z.object({
  language: z
    .string()
    .trim()
    .regex(/^([A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*)?$/, {
      message: 'Use a language tag like en, en-US or de-DE',
    }),
})

const LanguageForm: FC<{
  settings: VoiceSettings
  update: (patch: Partial<VoiceSettings>) => void
}> = ({ settings, update }) => {
  const form = useForm<z.infer<typeof languageFormSchema>>({
    resolver: zodResolver(languageFormSchema),
    values: { language: settings.language },
  })
  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit((values) => {
          update({ language: values.language })
          toast.success('Voice settings saved')
        })}
        className="flex flex-wrap items-end gap-3"
      >
        <FormField
          control={form.control}
          name="language"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Language</FormLabel>
              <FormControl>
                <Input
                  {...field}
                  className="sm:w-72"
                  placeholder={`${navigator.language} (browser language)`}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type="submit" size="sm" disabled={!form.formState.isDirty}>
          Save
        </Button>
      </form>
    </Form>
  )
}

const transcriptionFormSchema = z.object({
  model: z.string().trim().max(200),
  language: z
    .string()
    .trim()
    .regex(/^([A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*)?$/, {
      message: 'Use a language tag like en, en-US or de-DE',
    }),
})
type TranscriptionFormValues = z.infer<typeof transcriptionFormSchema>

const ProviderEngineSettings: FC<{
  settings: VoiceSettings
  update: (patch: Partial<VoiceSettings>) => void
}> = ({ settings, update }) => {
  const { data: providers, isLoading, error } = useTranscriptionProviders()
  const chosen =
    providers?.find((provider) => provider.id === settings.providerId) ??
    (settings.providerId ? undefined : providers?.[0])
  const form = useForm<TranscriptionFormValues>({
    resolver: zodResolver(transcriptionFormSchema),
    values: { model: settings.model, language: settings.language },
  })

  if (isLoading) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground text-sm">
        <Loader2 className="size-4 animate-spin" /> Checking your providers…
      </p>
    )
  }
  if (error) {
    return (
      <p className="text-destructive text-sm">
        Couldn’t reach Roo’s local server: {error.message}
      </p>
    )
  }
  if (!providers?.length) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="size-4" />
        <AlertTitle>None of your AI providers can transcribe speech</AlertTitle>
        <AlertDescription>
          <p>
            Transcription uses a provider’s OpenAI-style{' '}
            <code>/audio/transcriptions</code> endpoint. Add an{' '}
            <strong>OpenAI</strong> provider with an API key, or an{' '}
            <strong>OpenAI-compatible</strong> one whose server offers that
            endpoint (for example Groq, or a local Whisper server), or Azure
            OpenAI with a Whisper deployment. Then come back here.
          </p>
          <Button asChild size="sm" variant="outline" className="mt-2">
            <Link to="/settings/ai">Open AI & Agents</Link>
          </Button>
        </AlertDescription>
      </Alert>
    )
  }

  const staleChoice = settings.providerId && !chosen

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="font-medium text-sm">Provider</p>
        <Select
          value={settings.providerId ?? AUTO_PROVIDER}
          onValueChange={(value) =>
            update({ providerId: value === AUTO_PROVIDER ? null : value })
          }
        >
          <SelectTrigger
            className="w-full sm:w-96"
            aria-label="Transcription provider"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTO_PROVIDER}>
              Automatic ({providers[0]?.name})
            </SelectItem>
            {providers.map((provider) => (
              <SelectItem key={provider.id} value={provider.id}>
                {provider.name} ({provider.type})
              </SelectItem>
            ))}
            {staleChoice && (
              <SelectItem value={settings.providerId as string}>
                Removed provider
              </SelectItem>
            )}
          </SelectContent>
        </Select>
        {staleChoice && (
          <p className="text-destructive text-sm">
            The chosen provider no longer exists or can’t transcribe. Pick
            another.
          </p>
        )}
        <p className="text-muted-foreground text-xs">
          Your recording goes to this provider and is billed to its account.
        </p>
      </div>

      <Form {...form}>
        <form
          onSubmit={form.handleSubmit((values) => {
            update({ model: values.model, language: values.language })
            toast.success('Voice settings saved')
          })}
          className="space-y-4"
        >
          <FormField
            control={form.control}
            name="model"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Transcription model</FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    className="sm:w-96"
                    placeholder={
                      chosen?.defaultModel
                        ? `${chosen.defaultModel} (default)`
                        : 'Required, e.g. whisper-large-v3-turbo on Groq'
                    }
                  />
                </FormControl>
                <FormDescription>
                  {chosen?.defaultModel
                    ? `Leave blank to use ${chosen.defaultModel}.`
                    : 'This provider has no standard transcription model; enter the one its server offers.'}
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="language"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Language</FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    className="sm:w-96"
                    placeholder={`${navigator.language} (browser language)`}
                  />
                </FormControl>
                <FormDescription>
                  Telling the engine the language improves accuracy. Leave blank
                  to use the browser’s language.
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
          <Button type="submit" size="sm" disabled={!form.formState.isDirty}>
            Save
          </Button>
        </form>
      </Form>
    </div>
  )
}

const BrowserEngineStatus: FC<{ settings: VoiceSettings }> = ({ settings }) => {
  const language = settings.language || navigator.language
  const status = useBrowserSpeechStatus(language)
  const onDevice = status.data?.onDevice

  return (
    <div className="space-y-3 text-sm">
      <Alert>
        <AlertTriangle className="size-4" />
        <AlertTitle>May not work in this browser</AlertTitle>
        <AlertDescription>
          <p>
            Chrome’s online speech service needs Google API keys that Chromium
            builds like Roo don’t have, and in testing Roo’s on-device speech
            model installed and ran but returned no words. Shows live text while
            you speak when it does work. If dictation stays empty, switch to
            {localEngineLabel(isMacPlatform())} or your AI provider.
          </p>
        </AlertDescription>
      </Alert>
      {status.isLoading ? (
        <p className="text-muted-foreground">Checking…</p>
      ) : !status.data?.supported ? (
        <p className="text-destructive">
          This browser has no SpeechRecognition API.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <span>On-device model for {language}:</span>
          <Badge variant="outline">
            {onDevice === null
              ? 'not offered by this browser'
              : onDevice === 'available'
                ? 'installed'
                : onDevice === 'downloadable'
                  ? 'not downloaded'
                  : onDevice === 'downloading'
                    ? 'downloading…'
                    : 'not available for this language'}
          </Badge>
          {(onDevice === 'downloadable' || onDevice === 'downloading') && (
            <Button
              size="sm"
              variant="outline"
              disabled={status.installing}
              onClick={() => void status.install()}
            >
              {status.installing && <Loader2 className="size-4 animate-spin" />}
              {status.installing
                ? 'Downloading speech model…'
                : 'Download speech model'}
            </Button>
          )}
          {status.installFailed && (
            <span className="text-destructive">
              The browser refused to download the model.
            </span>
          )}
        </div>
      )}
    </div>
  )
}

const MicrophoneCard: FC = () => {
  const permission = useMicPermission()
  const [requesting, setRequesting] = useState(false)

  // This page is a normal tab, so Chrome can show its prompt here; the grant
  // covers the side panel too (same extension origin).
  const request = async () => {
    setRequesting(true)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      for (const track of stream.getTracks()) track.stop()
    } catch {
      // The permission state below shows the outcome.
    } finally {
      setRequesting(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Microphone</CardTitle>
        <CardDescription>
          Roo records in the side panel, which can’t show Chrome’s permission
          prompt, so allow the microphone once here.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-3 text-sm">
        {permission === 'granted' ? (
          <span className="flex items-center gap-2 text-green-600 dark:text-green-500">
            <CheckCircle2 className="size-4 shrink-0" /> Allowed
          </span>
        ) : permission === 'denied' ? (
          <>
            <span className="text-destructive">Blocked for Roo.</span>
            <Button size="sm" variant="outline" onClick={openMicSiteSettings}>
              Open site settings
            </Button>
            <span className="text-muted-foreground">
              Set Microphone to Allow, then come back.
            </span>
          </>
        ) : (
          <>
            <Button
              size="sm"
              onClick={() => void request()}
              disabled={requesting}
            >
              <Mic className="size-4" />
              Allow microphone
            </Button>
            <span className="text-muted-foreground">
              In Chrome’s prompt choose “Allow while visiting the site”, not
              “Allow this time”.
            </span>
          </>
        )}
      </CardContent>
    </Card>
  )
}

const TryItCard: FC<{ hotkeyEnabled: boolean }> = ({ hotkeyEnabled }) => {
  const [text, setText] = useState('')
  const [sent, setSent] = useState<string | null>(null)
  // Nothing tried out here may end up in a chat, or outlast this page.
  const [dictations] = useState(() => new Dictations())
  useEffect(() => () => dictations.discardAll(), [dictations])
  useEffect(() => {
    if (sent === null) return
    const timer = setTimeout(() => setSent(null), 4000)
    return () => clearTimeout(timer)
  }, [sent])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    setSent(text)
    setText('')
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Try it</CardTitle>
        <CardDescription>
          Click or hold the mic, or hold your shortcut while this page has
          focus. Nothing here is sent anywhere.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <form onSubmit={submit} className="relative mt-12 flex items-end gap-1">
          <VoiceInputButton
            input={text}
            onInputChange={setText}
            chatId="try-it"
            dictations={dictations}
            listenToPageHotkey={false}
            hotkeyEnabled={hotkeyEnabled}
          />
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={2}
            placeholder="Your words appear here"
            className="min-h-[42px] flex-1 resize-none rounded-2xl border border-border/50 bg-muted/50 px-4 py-2.5 text-sm outline-none focus:border-[var(--accent-orange)]"
          />
        </form>
        {sent !== null && (
          <p className="text-muted-foreground text-sm">
            Auto-send would have sent: “{sent}”
          </p>
        )}
      </CardContent>
    </Card>
  )
}
