import {
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  Github,
  RotateCcw,
} from 'lucide-react'
import type { FC } from 'react'
import { toast } from 'sonner'
import { MessageResponse } from '@/components/ai-elements/message'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { sentry } from '@/lib/sentry/sentry'
import { buildFeedbackIssueUrl } from './survey-feedback-url'
import {
  type SurveySummary,
  surveyInsightsMarkdown,
  surveySummaryToMarkdown,
  surveyTranscriptMarkdown,
} from './survey-summary'

interface Props {
  summary: SurveySummary
  onReset: () => void
}

function download(filename: string, type: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

export const SurveySummaryView: FC<Props> = ({ summary, onReset }) => {
  const stamp = summary.completedAt.slice(0, 10)

  const copyMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(surveySummaryToMarkdown(summary))
      toast.success('Summary copied')
    } catch (e) {
      sentry.captureException(e, {
        extra: { message: 'Failed to copy the survey summary' },
      })
      toast.error('Could not copy the summary')
    }
  }

  // Opens GitHub's new-issue form, prefilled. The user reviews it there and
  // nothing is posted unless they submit it.
  const sendFeedback = () => {
    window.open(buildFeedbackIssueUrl(summary), '_blank', 'noopener')
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="mb-4 flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-green-500/10">
            <CheckCircle2 className="h-5 w-5 text-green-500" />
          </div>
          <div>
            <h3 className="font-semibold text-lg">Thank you!</h3>
            <p className="text-muted-foreground text-xs">
              Saved on this computer ·{' '}
              {summary.model
                ? `${summary.model.provider} / ${summary.model.model}`
                : 'model unknown'}{' '}
              · {summary.questionsAnswered} answers
            </p>
          </div>
        </div>

        <div className="text-sm">
          <MessageResponse>{surveyInsightsMarkdown(summary)}</MessageResponse>
        </div>

        <Collapsible className="mt-4 rounded-lg border border-border">
          <CollapsibleTrigger className="flex w-full items-center justify-between px-3 py-2 font-medium text-sm">
            Transcript
            <ChevronDown className="h-4 w-4" />
          </CollapsibleTrigger>
          <CollapsibleContent className="border-border border-t px-3 py-2 text-sm">
            <MessageResponse>
              {surveyTranscriptMarkdown(summary)}
            </MessageResponse>
          </CollapsibleContent>
        </Collapsible>

        <div className="mt-4 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={copyMarkdown}>
            <Copy className="mr-1 h-3.5 w-3.5" />
            Copy Markdown
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              download(
                `roo-survey-${stamp}.md`,
                'text/markdown',
                surveySummaryToMarkdown(summary),
              )
            }
          >
            <Download className="mr-1 h-3.5 w-3.5" />
            Markdown
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              download(
                `roo-survey-${stamp}.json`,
                'application/json',
                `${JSON.stringify(summary, null, 2)}\n`,
              )
            }
          >
            <Download className="mr-1 h-3.5 w-3.5" />
            JSON
          </Button>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
        <h4 className="mb-1 font-medium text-sm">
          Help improve Roo (optional)
        </h4>
        <p className="mb-3 text-muted-foreground text-xs">
          Opens a prefilled issue on GitHub (itsramananshul/Roo) with this
          summary. You can edit or remove anything there, and nothing is sent
          unless you submit it. Long transcripts are shortened to fit the link.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={sendFeedback}>
            <Github className="mr-1 h-3.5 w-3.5" />
            Send feedback to the Roo developers
          </Button>
          <Button size="sm" variant="ghost" onClick={onReset}>
            <RotateCcw className="mr-1 h-3.5 w-3.5" />
            Start another survey
          </Button>
        </div>
      </div>
    </div>
  )
}
