/**
 * Types for the parts of citeproc-js (npm "citeproc", no bundled typings)
 * that citations.ts uses.
 */
declare module 'citeproc' {
  interface CiteprocSys {
    retrieveLocale(lang: string): string
    retrieveItem(id: string): unknown
  }

  class Engine {
    constructor(
      sys: CiteprocSys,
      style: string,
      lang?: string,
      forceLang?: boolean,
    )
    setOutputFormat(format: 'text' | 'html' | 'rtf'): void
    updateItems(ids: string[]): void
    makeBibliography(): [Record<string, unknown>, string[]] | false
    makeCitationCluster(items: Array<{ id: string }>): string
  }

  const CSL: { Engine: typeof Engine }
  export default CSL
}
