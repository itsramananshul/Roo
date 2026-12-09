import { z } from 'zod/v4'
import { describeConsent, dismissConsent } from './consent/dismiss'
import { defineTool } from './framework'

/** Detection attempts (~500ms apart) when the agent asks explicitly. */
const TOOL_DETECT_RETRIES = 10

export const consent_dismiss = defineTool({
  name: 'consent_dismiss',
  description:
    'Dismiss a cookie-consent banner on a page, choosing "reject all" / "only necessary" when offered (never accept). Uses DuckDuckGo autoconsent rules, then common-CMP fallbacks. Returns what was found and done; web_read already calls this before extracting.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
    })
    .strict(),
  annotations: {
    title: 'Dismiss cookie banner',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  handler: async (args, ctx, response) => {
    const { session } = await ctx.session.pages.getSession(args.page)
    const result = await dismissConsent(session, {
      detectRetries: TOOL_DETECT_RETRIES,
      signal: ctx.signal,
    })
    response.text(describeConsent(result))
    response.data({
      page: args.page,
      status: result.status,
      cmp: result.cmp ?? null,
      method: result.method ?? null,
    })
    return undefined
  },
})
