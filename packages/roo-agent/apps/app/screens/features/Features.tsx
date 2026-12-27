import {
  ArrowDown,
  ArrowRight,
  BookOpenText,
  Bot,
  Brain,
  Briefcase,
  CalendarClock,
  Hand,
  History,
  LinkIcon,
  MessageSquarePlus,
  MessagesSquare,
  Mic,
  NotebookPen,
  ScanText,
  Smartphone,
} from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import GithubLogo from '@/assets/github-logo.svg'
import { PillIndicator } from '@/components/elements/pill-indicator'
import { Button } from '@/components/ui/button'
import {
  ROO_LAUNCH_CAPTIONS_URL,
  ROO_LAUNCH_POSTER_URL,
  ROO_LAUNCH_VIDEO_URL,
} from '@/lib/constants/mediaUrls'
import { docsUrl, productRepositoryUrl } from '@/lib/constants/productUrls'
import { cn } from '@/lib/utils'
import { BentoCard, type Feature } from './BentoCard'
import { VideoFrame } from './VideoFrame'

// Each card describes a shipped feature; the source of truth is docs/*.mdx.
export const features: Feature[] = [
  {
    id: 'one-chat',
    Icon: MessagesSquare,
    tag: 'SIDE PANEL',
    title: 'One chat that asks or does',
    description:
      'Ask a question or hand over a task in the same chat. There is no Chat/Agent switch.',
    detailedDescription:
      "Open the side panel with Alt+A and type. Every message goes to a full agent that can answer from the page you are on or do the work in your browser. The access mode pill decides how much it may do on its own: Full access, Auto, or Manual. Runs happen in Roo's local server, so you can switch tabs, close the panel or keep browsing while it works, and several conversations can run at once.",
    highlights: [
      'Page context included: the active tab and any tab you add with @',
      'Access modes: Full access, Auto or Manual; Auto and Manual ask first',
      '/goal keeps working until the goal is done or blocked on you',
      'Run timeline, branching and search across conversations',
    ],
    gridClass: 'md:col-span-2',
  },
  {
    id: 'agents-and-models',
    Icon: Bot,
    tag: 'AGENTS',
    title: 'Any agent or model',
    description:
      'Claude Code, Codex, OpenCode or your own API keys and local models.',
    detailedDescription:
      "Each conversation is pinned to its own agent and model. Run a coding-agent CLI through the Agent Client Protocol (Claude Code and Codex are built in; add others such as OpenCode or Gemini CLI), or use Roo's native agent with an API key from Anthropic, OpenAI, Google or OpenRouter, a ChatGPT or Copilot subscription, or a local model in Ollama or LM Studio. CLI agents get Roo's browser tools over MCP.",
    highlights: [
      'Claude Code and Codex built in; add any ACP agent',
      'Native providers: Anthropic, OpenAI, Google, OpenRouter',
      'Local models through Ollama and LM Studio',
      'Pick the model per conversation',
    ],
    gridClass: 'md:col-span-1',
  },
  {
    id: 'reads-anything',
    Icon: ScanText,
    tag: 'DOCUMENTS',
    title: 'Reads anything',
    description:
      'PDFs, Word, Excel and PowerPoint files, and scanned pages through on-device OCR.',
    detailedDescription:
      "Drop a file on the composer or point the agent at one. Roo reads PDFs (scanned pages are OCR'd with Apple Vision or Windows OCR on your machine), DOCX, XLSX, PPTX, CSV, Markdown, JSON, HTML and images. Long documents are paged rather than cut off, and invoices can be parsed into vendor, dates, totals and line items with arithmetic checks.",
    highlights: [
      'PDF, DOCX, XLSX, PPTX, CSV, Markdown and images',
      'On-device OCR for scans and screenshots',
      'Long files are read page by page, never truncated',
      'Invoice parsing with arithmetic checks',
    ],
    gridClass: 'md:col-span-1',
  },
  {
    id: 'real-work',
    Icon: Briefcase,
    tag: 'TASKS',
    title: 'Does the real work',
    description:
      'Fills forms, crawls sites, extracts data and writes the documents you need.',
    detailedDescription:
      'The agent works in your signed-in browser: it clicks, types and fills forms, follows a site page by page, and pulls tables and repeated items into JSON, CSV or Excel. When the job needs a deliverable it writes one: a PDF, Word document, Excel workbook, CSV or PowerPoint deck, or a filled-in PDF form. It checks the page before calling a task done.',
    highlights: [
      'Fill web forms and fillable PDF forms',
      'Crawl a site and extract tables into JSON, CSV or XLSX',
      'Create PDF, DOCX, XLSX, CSV and PPTX files',
      'Verify the result before reporting it done',
    ],
    gridClass: 'md:col-span-2',
  },
  {
    id: 'steering',
    Icon: MessageSquarePlus,
    tag: 'STEERING',
    title: 'Steer it mid-run',
    description:
      'Send a correction while the agent works. It picks it up without starting over.',
    detailedDescription:
      'You never have to stop a run to change course. Type while the agent works and press Send: with a model, your message is folded into its next step; with a CLI agent, it is queued as the next turn. Pending messages show as chips you can edit or cancel, and anything that could not be delivered is marked so you know.',
    highlights: [
      'Send without stopping the run',
      'Edit or cancel a queued message',
      'Undelivered messages are clearly marked',
      'Stop is always one click away',
    ],
    gridClass: 'md:col-span-2',
  },
  {
    id: 'playbooks',
    Icon: NotebookPen,
    tag: 'PLAYBOOKS',
    title: 'Playbooks',
    description:
      'Save a run as reusable steps, or give the agent standing rules for a site.',
    detailedDescription:
      'Every assistant message has a Save as playbook action that turns the run into steps described by role and label, so they survive a page reload. Later, say "Run playbook weekly expense report" and the agent adapts the steps to the current page. Site playbooks hold standing guidance for one website and are shown to the agent whenever you are on it. Secrets are never stored.',
    highlights: [
      'Record any run as a skill',
      'Site playbooks apply automatically on that site',
      'Steps survive page reloads',
      'Steps containing secrets are refused',
    ],
    gridClass: 'md:col-span-1',
  },
  {
    id: 'schedules',
    Icon: CalendarClock,
    tag: 'AUTOMATION',
    title: 'Schedules and watches',
    description:
      'Run a prompt daily or every few hours, and get notified when a page changes.',
    detailedDescription:
      'A scheduled task runs a prompt for you on a timer with the agent you choose, retries failed runs, and notifies you if the last attempt fails. Each run shows what changed since last time. Page watches check a page, or one part of it, on an interval you choose and notify you when its text changes.',
    highlights: [
      'Daily, every N hours or every N minutes',
      'Automatic retries and failure notifications',
      'See what changed since the last run',
      'Watch a page or a CSS selector for changes',
    ],
    gridClass: 'md:col-span-1',
  },
  {
    id: 'memory',
    Icon: Brain,
    tag: 'MEMORY',
    title: 'Memory',
    description:
      'Roo remembers your preferences, projects, people and site rules.',
    detailedDescription:
      'Personal memory keeps facts, preferences, projects, people, instructions and site rules. Notes can be added by you or learned from a chat, and each one shows where it came from and how often it is used. Pin a note to include it in every turn, or switch memory off for a conversation.',
    highlights: [
      'Facts, preferences, projects and people',
      'Site rules that apply only on that site',
      'See where each note came from',
      'Turn memory on or off per conversation',
    ],
    gridClass: 'md:col-span-2',
  },
  {
    id: 'voice',
    Icon: Mic,
    tag: 'VOICE',
    title: 'Push-to-talk voice',
    description:
      'Hold Right Option/Alt and speak. Roo can read answers aloud too.',
    detailedDescription:
      "Hold the hotkey (Right Option/Alt by default) on a web page or in the panel to dictate a message; if the panel is closed, the hotkey opens it. Roo transcribes on your computer by default when it can; if you choose a speech-to-text provider instead, the recording goes to that provider. Read aloud speaks any answer with the browser's built-in speech synthesis.",
    highlights: [
      'Hold-to-talk from any page',
      'Configurable hotkey',
      'Optional send when you let go',
      'Read aloud on any answer',
    ],
    gridClass: 'md:col-span-2',
  },
  {
    id: 'handoff',
    Icon: Hand,
    tag: 'HANDOFF',
    title: 'Pop-ups and CAPTCHAs',
    description:
      'At a CAPTCHA, sign-in or payment step, the agent hands you the tab and waits.',
    detailedDescription:
      'The agent uses the sessions already in your browser and never types credentials into a page it opened on its own. When it reaches a login wall, a CAPTCHA or a payment step it cannot complete itself, it hands you the tab, waits until you press Done, then carries on. It also closes pop-up windows and answers page dialogs that would otherwise freeze the page. In Manual and Auto, Roo asks before it sends, buys or deletes something, uploads a file or keeps a download that may be harmful; Manual also asks before every other change. Full access acts without asking.',
    highlights: [
      'Takeover for CAPTCHAs and sign-ins',
      'Hands over payment details it cannot provide',
      'Closes unwanted pop-ups and dialogs',
      'Rejects cookie banners for you',
    ],
    gridClass: 'md:col-span-1',
  },
  {
    id: 'browsing-recall',
    Icon: History,
    tag: 'RECALL',
    title: 'Browsing recall',
    description:
      'Ask about a page you saw last week. On unless you turn it off.',
    detailedDescription:
      'With browsing memory on, Roo keeps a searchable record of pages you visit, for 7 to 365 days (90 by default), and the agent can search it to find "that article about…" by title, URL, time or content. It is on by default; remembered pages show up under Pages I\'ve seen, and you can delete everything at any time.',
    highlights: [
      'On by default, one switch turns it off',
      'Keep 7 to 365 days of pages',
      'Search by content, title, URL or time',
      'Delete everything at any time',
    ],
    gridClass: 'md:col-span-1',
  },
  {
    id: 'phone-control',
    Icon: Smartphone,
    tag: 'PHONE',
    title: 'Phone control',
    description:
      'Pair your phone to chat with Roo, answer its questions and stop runs from anywhere in the house.',
    detailedDescription:
      "Turn on Allow paired phones, show a pairing code, and scan it with your phone. From the phone you can send messages, watch tool activity, stop a run, answer the agent's questions and approvals, and view a screenshot of the active tab. It is off by default and works over your local network or Tailscale.",
    highlights: [
      'Pair with a QR code or six-digit code',
      'Answer questions and approve steps remotely',
      'Stop a run from your phone',
      'See a screenshot of the active tab',
    ],
    gridClass: 'md:col-span-2',
  },
]

/**
 * @public
 */
export const FeaturesPage: FC = () => {
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  const handleStart = async () => {
    const newtabUrl = chrome.runtime.getURL('app.html')
    const [currentTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    })
    await chrome.tabs.create({ url: newtabUrl })
    if (currentTab.id) {
      await chrome.tabs.remove(currentTab.id)
    }
  }

  return (
    <div className="min-h-screen bg-background">
      {/* Hero Section */}
      <section className="relative border-border/40 border-b">
        <div className="mx-auto max-w-6xl px-6 py-16 md:py-20">
          <div className="space-y-8 text-center">
            {/* Header */}
            <div className="space-y-6">
              <PillIndicator
                text="WELCOME"
                className={`transition-all delay-100 duration-700 ${mounted ? 'translate-y-0 opacity-100' : 'translate-y-4 opacity-0'}`}
              />

              <div className="space-y-4">
                <h1
                  className={cn(
                    'font-bold text-4xl leading-tight tracking-tight md:text-5xl',
                    'transition-all delay-200 duration-700 md:text-7xl',
                    mounted ? 'scale-100 opacity-100' : 'scale-95 opacity-0',
                  )}
                >
                  Why Switch to{' '}
                  <span className="text-[var(--accent-orange)]">Roo?</span>
                </h1>
                <p
                  className={cn(
                    'mx-auto max-w-2xl text-lg text-muted-foreground leading-relaxed',
                    'transition-all delay-300 duration-700',
                    mounted
                      ? 'translate-y-0 opacity-100'
                      : 'translate-y-4 opacity-0',
                  )}
                >
                  Watch the launch video, then scroll down to see what Roo can
                  do for you.
                </p>
              </div>
            </div>

            {/* Centered Large Video */}
            <VideoFrame
              title="github.com/itsramananshul/Roo"
              className={cn(
                'transition-all delay-500 duration-700',
                mounted
                  ? 'translate-y-0 opacity-100'
                  : 'translate-y-4 opacity-0',
              )}
            >
              <video
                className="h-full w-full"
                src={chrome.runtime.getURL(ROO_LAUNCH_VIDEO_URL)}
                poster={chrome.runtime.getURL(ROO_LAUNCH_POSTER_URL)}
                title="Roo launch video"
                autoPlay
                muted
                loop
                playsInline
                controls
              >
                <track
                  kind="captions"
                  srcLang="en"
                  label="English"
                  src={chrome.runtime.getURL(ROO_LAUNCH_CAPTIONS_URL)}
                />
              </video>
            </VideoFrame>
          </div>
        </div>

        <div
          className={cn(
            'animation-duration-[3s] absolute bottom-0.5 left-1/2 flex -translate-x-1/2 animate-bounce flex-col items-center gap-3',
            'transition-opacity delay-[2000ms] duration-700',
            mounted ? 'opacity-100' : 'opacity-0',
          )}
        >
          <div className="text-center">
            <p className="mb-2 font-medium text-muted-foreground text-xs">
              Scroll for Features
            </p>
            <ArrowDown className="mx-auto h-6 w-6 text-[var(--accent-orange)]" />
          </div>
        </div>
      </section>

      {/* Features Bento Grid */}
      <section className="mx-auto max-w-7xl px-6 py-16 md:py-20">
        <div className="mb-12 space-y-3 text-center">
          <p className="font-semibold text-muted-foreground text-xs uppercase tracking-widest">
            FEATURES
          </p>
          <h2 className="font-bold text-3xl tracking-tight md:text-4xl">
            Explore What&apos;s{' '}
            <span className="text-[var(--accent-orange)]">Possible</span>
          </h2>
          <p className="mx-auto max-w-2xl text-muted-foreground">
            Skim the highlights below, then click any card for the details.
          </p>
        </div>

        {/* Bento Grid */}
        {mounted && (
          <div className="grid gap-4 md:grid-cols-3">
            {features.map((feature, index) => (
              <BentoCard
                key={feature.id}
                feature={feature}
                mounted={mounted}
                index={index}
              />
            ))}
          </div>
        )}

        <div className="mt-8 text-center">
          <p className="text-muted-foreground text-sm">
            Every feature is covered step by step in the{' '}
            <a
              href={docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[var(--accent-orange)] underline-offset-4 hover:underline"
            >
              documentation
            </a>
            .
          </p>
        </div>
      </section>

      <section className="mx-auto max-w-7xl border-border/40 border-y px-6 py-16">
        <div className="mx-auto max-w-5xl">
          <div className="mb-8 flex items-center gap-3">
            <LinkIcon className="h-6 w-6 text-[var(--accent-orange)]" />
            <h2 className="font-bold text-3xl">
              Join our community and help us improve{' '}
              <span className="text-[var(--accent-orange)]">Roo!</span>
            </h2>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {/* GitHub */}
            <a
              href={productRepositoryUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="community-card group flex items-start gap-4 rounded-xl border border-border bg-card p-6 transition-all hover:-translate-y-1 hover:border-[var(--accent-orange)]/50 hover:bg-card/80 hover:shadow-[var(--accent-orange)]/5 hover:shadow-lg"
            >
              <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center overflow-hidden rounded-lg bg-foreground/10 transition-all group-hover:scale-110 group-hover:bg-foreground/20">
                <img
                  src={GithubLogo}
                  className="h-full w-full"
                  alt="github-logo"
                />
              </div>
              <div className="space-y-1">
                <h3 className="font-semibold text-lg transition-colors group-hover:text-[var(--accent-orange)]">
                  GitHub
                </h3>
                <p className="text-muted-foreground text-sm">
                  Star our repository
                </p>
              </div>
            </a>

            {/* Documentation */}
            <a
              href={docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="community-card group flex items-start gap-4 rounded-xl border border-border bg-card p-6 transition-all hover:-translate-y-1 hover:border-[var(--accent-orange)]/50 hover:bg-card/80 hover:shadow-[var(--accent-orange)]/5 hover:shadow-lg"
            >
              <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-lg bg-[var(--accent-orange)]/10 transition-all group-hover:scale-110 group-hover:bg-[var(--accent-orange)]/20">
                <BookOpenText className="h-6 w-6 text-[var(--accent-orange)]" />
              </div>
              <div className="space-y-1">
                <h3 className="font-semibold text-lg transition-colors group-hover:text-[var(--accent-orange)]">
                  Documentation
                </h3>
                <p className="text-muted-foreground text-sm">Learn more</p>
              </div>
            </a>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-7xl px-6 pt-16 pb-56">
        <div className="space-y-4 text-center">
          <Button
            onClick={handleStart}
            size="lg"
            className="bg-[var(--accent-orange)] text-white shadow-[var(--accent-orange)]/25 shadow-lg hover:bg-[var(--accent-orange)]/90"
          >
            Start Using Roo
            <ArrowRight className="ml-2 h-4 w-4" />
          </Button>
        </div>
      </section>
    </div>
  )
}
