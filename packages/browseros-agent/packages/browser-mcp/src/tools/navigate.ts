import type { LoadState } from '@browseros/browser-core/core/navigation'
import { TIMEOUTS } from '@browseros/shared/constants/timeouts'
import { z } from 'zod/v4'
import { defineTool, errorResult } from './framework'

export const navigate = defineTool({
  name: 'navigate',
  description:
    'Navigate a page: load a url, or go back/forward/reload. Returns a fresh snapshot of the resulting page (navigation invalidates refs, so old [ref=eN] handles no longer apply). A slow page is never abandoned: if it is still loading when control returns, the result says "page still loading" with its readyState while the browser keeps loading; snapshot or wait again later. reload also discards a JavaScript dialog the agent cannot answer (one that was open before the agent attached).',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['url', 'back', 'forward', 'reload']).default('url'),
      url: z.string().optional().describe('Required when action is "url".'),
    })
    .strict(),
  annotations: {
    title: 'Navigate page',
    destructiveHint: true,
  },
  handler: async (args, ctx, response) => {
    const nav = ctx.session.nav(args.page)
    // Return control at this point instead of blocking on a slow page; the
    // load itself is never stopped, and Stop ends the wait earlier.
    const wait = {
      signal: ctx.signal,
      returnAfterMs: TIMEOUTS.PAGE_LOAD_WAIT,
    }
    let load: LoadState | undefined
    switch (args.action) {
      case 'url':
        if (!args.url)
          return errorResult('navigate: url is required for action="url".')
        load = await nav.goto(args.url, wait)
        break
      case 'back':
        load = await nav.back(wait)
        break
      case 'forward':
        load = await nav.forward(wait)
        break
      case 'reload':
        load = await nav.reload(wait)
        break
    }

    const refreshed = await ctx.session.pages.refresh(args.page)
    const origin =
      refreshed?.url ?? ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
    // `load` is undefined only for lightweight test fakes of Navigation.
    const stillLoading = load !== undefined && !load.complete
    response.text(
      stillLoading
        ? `navigated (${args.action}) -> ${origin}; page still loading (${load?.url || origin}, readyState=${load?.readyState}). The browser keeps loading it; snapshot or wait again to see more.`
        : `navigated (${args.action}) -> ${origin}`,
    )
    response.data({
      page: args.page,
      url: origin,
      ...(stillLoading && { loading: true, readyState: load?.readyState }),
    })
    response.includeSnapshot(args.page)
    return undefined
  },
})
