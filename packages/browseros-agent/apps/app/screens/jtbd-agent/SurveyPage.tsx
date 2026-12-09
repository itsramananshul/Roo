import { Loader2 } from 'lucide-react'
import type { FC } from 'react'
import { Chat } from './SurveyChat'
import { Header } from './SurveyHeader'
import { SurveySummaryView } from './SurveySummaryView'
import { Welcome } from './SurveyWelcome'
import { useSavedSurveyResults, useSurveyInterview } from './survey-chat.hooks'

export interface SurveyPageProps {
  /** Interview length from the page URL; clamped to a sensible range. */
  maxTurns?: number
  /** Accepted for old links; the local interview has a single script. */
  experimentId?: string
}

export const SurveyPage: FC<SurveyPageProps> = ({ maxTurns }) => {
  const survey = useSurveyInterview({ maxQuestions: maxTurns })
  const saved = useSavedSurveyResults()
  const lastResult = saved[0]

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <Header />

      {survey.phase === 'idle' && (
        <Welcome
          onStart={survey.start}
          isLoading={survey.isStreaming}
          maxQuestions={survey.maxQuestions}
          onViewLast={
            lastResult ? () => survey.showSummary(lastResult) : undefined
          }
        />
      )}

      {survey.phase === 'active' && (
        <Chat
          messages={survey.messages}
          isStreaming={survey.isStreaming}
          error={survey.error}
          answeredCount={survey.answeredCount}
          onSendMessage={survey.respond}
          onStop={survey.stop}
          onRetry={survey.retry}
          onFinish={survey.finish}
        />
      )}

      {survey.phase === 'summarizing' && (
        <div className="flex items-center justify-center gap-3 rounded-xl border border-border bg-card p-8 text-muted-foreground text-sm shadow-sm">
          <Loader2 className="h-4 w-4 animate-spin" />
          Writing your summary
          {survey.model ? ` with ${survey.model.model}` : ''}...
        </div>
      )}

      {survey.phase === 'completed' && survey.summary && (
        <SurveySummaryView summary={survey.summary} onReset={survey.reset} />
      )}
    </div>
  )
}
