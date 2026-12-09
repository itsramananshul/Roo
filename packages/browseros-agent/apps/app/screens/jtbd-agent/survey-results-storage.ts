import { storage } from '@wxt-dev/storage'
import type { SurveySummary } from './survey-summary'

/** Finished survey results, newest first, kept only in this browser. */
const MAX_SAVED_SURVEY_RESULTS = 20

export const surveyResultsStorage = storage.defineItem<SurveySummary[]>(
  'local:rooSurveyResults',
  { fallback: [] },
)

export async function saveSurveyResult(summary: SurveySummary): Promise<void> {
  const current = await surveyResultsStorage.getValue()
  await surveyResultsStorage.setValue(
    [summary, ...current.filter((s) => s.id !== summary.id)].slice(
      0,
      MAX_SAVED_SURVEY_RESULTS,
    ),
  )
}
