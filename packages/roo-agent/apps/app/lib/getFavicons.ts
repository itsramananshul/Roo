/**
 * The icon the browser already has for `pageUrl`, from its own favicon store
 * (the extension `_favicon` endpoint). Nothing is sent over the network, so
 * the sites the user visits are not shared with a favicon service. Pages the
 * browser has no icon for get its default globe.
 */
export const localFaviconUrl = (pageUrl: string, size = 32): string => {
  const url = new URL(chrome.runtime.getURL('/_favicon/'))
  url.searchParams.set('pageUrl', pageUrl)
  url.searchParams.set('size', String(size))
  return url.toString()
}

/**
 * @public
 */
export const getFavicons = (host: string) =>
  localFaviconUrl(`https://${host}/`, 28)
