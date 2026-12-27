import type { LoadState } from '@roo/browser-core/core/navigation'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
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
    // Only an explicit incomplete LoadState means "still loading"; anything
    // else (e.g. a Navigation stand-in returning nothing) counts as arrived.
    const stillLoading = load?.complete === false
    const where = arrival(args.action, args.url, origin, load)
    if (load?.awaitingResponse) {
      // The browser holds every read of the page until the server answers,
      // so a snapshot now would only wait with it.
      response.text(
        `${where}. The browser keeps waiting for it and the page cannot be read until it answers: check back with snapshot in a while, or navigate elsewhere if the site is down.`,
      )
      response.data({
        page: args.page,
        url: load.url || origin,
        loading: true,
        awaitingServer: true,
      })
      return undefined
    }
    response.text(
      load?.dialog
        ? `${where}; a JavaScript dialog opened before the page finished loading. Answer it with \`dialog\`; loading resumes after.`
        : stillLoading
          ? `${where}; page still loading (${load?.url || origin}, readyState=${load?.readyState}). The browser keeps loading it; snapshot or wait again to see more.`
          : where,
    )
    response.data({
      page: args.page,
      url: origin,
      ...(stillLoading && { loading: true, readyState: load?.readyState }),
      ...(load?.dialog && { dialog: true }),
      ...(load?.noHistory && { noHistory: true }),
      ...(load?.failed && { failed: load.failed }),
      ...(load?.download && { download: true }),
    })
    // Nothing new to read, and in Auto and Manual the user would be asked about
    // the page the tab stayed on instead of the address the agent named.
    const stayed =
      load?.noHistory || load?.download || load?.failed === 'net::ERR_ABORTED'
    if (!stayed && load?.complete !== false) response.includeSnapshot(args.page)
    return undefined
  },
})

/** Where the page ended up, said plainly when it is not where it was sent. */
function arrival(
  action: string,
  requested: string | undefined,
  origin: string,
  load: LoadState | undefined,
): string {
  if (load?.awaitingResponse) {
    const target = load.url || origin
    if (action === 'url')
      return `navigate to ${target}: the server has not answered yet`
    if (action === 'reload')
      return `reload ${target}: the server has not answered yet`
    return `navigate ${action} to ${target}: the server has not answered yet`
  }
  if (load?.noHistory) {
    return `navigate ${action}: there is no page to go ${action} to; still on ${origin}`
  }
  if (load?.download) {
    return `${requested} is a file, so the browser downloads it instead of opening it (see \`downloads\`); the page is still ${origin}`
  }
  // ERR_ABORTED is also a server answering "no content" or a newer navigation
  // taking over: the page stayed, or is already on its way elsewhere.
  if (load?.failed) {
    return `${requested} could not be loaded (${load.failed}); the page is now ${origin}`
  }
  return `navigated (${action}) -> ${origin}`
}
