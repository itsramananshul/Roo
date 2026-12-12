import { storage } from '@wxt-dev/storage'
import type { SurveyResponse } from './survey-questions'

/** Finished surveys, newest first, kept only in this browser. */
const MAX_SAVED_SURVEY_RESPONSES = 20

export const surveyResponsesStorage = storage.defineItem<SurveyResponse[]>(
  'local:rooSurveyResponses',
  { fallback: [] },
)

export async function saveSurveyResponse(
  response: SurveyResponse,
): Promise<void> {
  const current = await surveyResponsesStorage.getValue()
  await surveyResponsesStorage.setValue(
    [response, ...current.filter((s) => s.id !== response.id)].slice(
      0,
      MAX_SAVED_SURVEY_RESPONSES,
    ),
  )
}
