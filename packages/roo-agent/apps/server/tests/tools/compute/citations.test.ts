import { describe, expect, it } from 'bun:test'
import {
  arxivDoi,
  bibtexKey,
  type CslItem,
  classifyId,
  openLibraryToCsl,
  pageDoi,
  pageToCsl,
  parseName,
  readPageMetadata,
  toBibtex,
  validIsbn,
} from '../../../src/tools/compute/citation-data'
import {
  formatWithCsl,
  normalizeCsl,
} from '../../../src/tools/compute/citations'
import { isPrivateAddress } from '../../../src/tools/compute/net'

const ARTICLE: CslItem = {
  id: 'x',
  type: 'article-journal',
  title: 'Nanometre-scale thermometry in a living cell',
  author: [
    { family: 'Kucsko', given: 'G.' },
    { family: 'Maurer', given: 'P. C.' },
  ],
  'container-title': 'Nature',
  volume: '500',
  issue: '7460',
  page: '54-58',
  issued: { 'date-parts': [[2013, 7, 31]] },
  DOI: '10.1038/nature12373',
}

describe('identifiers', () => {
  it('recognises DOIs in their usual forms', () => {
    expect(classifyId('10.1038/nature12373')).toEqual({
      kind: 'doi',
      value: '10.1038/nature12373',
    })
    expect(classifyId('https://doi.org/10.1038/nature12373').kind).toBe('doi')
    expect(classifyId('doi:10.1000/xyz123').value).toBe('10.1000/xyz123')
  })

  it('recognises arXiv ids, links and arXiv DOIs', () => {
    expect(classifyId('arXiv:1706.03762')).toEqual({
      kind: 'arxiv',
      value: '1706.03762',
    })
    expect(classifyId('https://arxiv.org/abs/1706.03762v7').value).toBe(
      '1706.03762v7',
    )
    expect(classifyId('https://arxiv.org/pdf/2101.00001.pdf').value).toBe(
      '2101.00001',
    )
    expect(classifyId('hep-th/9901001').kind).toBe('arxiv')
    expect(classifyId('10.48550/arXiv.1706.03762').kind).toBe('arxiv')
    expect(arxivDoi('1706.03762v7')).toBe('10.48550/arXiv.1706.03762')
  })

  it('validates ISBN check digits', () => {
    expect(validIsbn('9780262033848')).toBe(true)
    expect(validIsbn('0262033844')).toBe(true)
    expect(validIsbn('080442957X')).toBe(true)
    expect(classifyId('ISBN 978-0-262-03384-8')).toEqual({
      kind: 'isbn',
      value: '9780262033848',
    })
    expect(() => classifyId('978-0-262-03384-9')).toThrow(/check digit/)
  })

  it('treats web addresses as URLs and rejects nonsense', () => {
    expect(classifyId('example.com/page').value).toBe(
      'https://example.com/page',
    )
    expect(() => classifyId('hello world')).toThrow(/Cannot tell/)
  })
})

describe('metadata', () => {
  it('splits personal names and keeps organisations whole', () => {
    expect(parseName('Doe, Jane')).toEqual({ family: 'Doe', given: 'Jane' })
    expect(parseName('Jane Q. Doe')).toEqual({
      given: 'Jane Q.',
      family: 'Doe',
    })
    expect(parseName('Ludwig van Beethoven')).toEqual({
      given: 'Ludwig',
      family: 'van Beethoven',
    })
    expect(parseName('World Health Organization')).toEqual({
      literal: 'World Health Organization',
    })
  })

  it('maps an Open Library record to a CSL book', () => {
    const item = openLibraryToCsl('9780262033848', {
      title: 'Introduction to Algorithms',
      authors: [{ name: 'Thomas H. Cormen' }],
      publishers: [{ name: 'MIT Press' }],
      publish_places: [{ name: 'Cambridge, Mass' }],
      publish_date: 'July 31, 2009',
    })
    expect(item).toMatchObject({
      type: 'book',
      publisher: 'MIT Press',
      issued: { 'date-parts': [[2009]] },
      author: [{ family: 'Cormen', given: 'Thomas H.' }],
    })
  })

  it('reads Highwire, Open Graph and JSON-LD page metadata', () => {
    const html = `<html><head><title>Ignored | Site</title>
      <meta name="citation_title" content="Deep &amp; Wide">
      <meta name="citation_author" content="Smith, Ann">
      <meta name="citation_author" content="Bob Jones">
      <meta name="citation_journal_title" content="J. Things">
      <meta name="citation_publication_date" content="2021/04/05">
      <meta name="citation_volume" content="12"><meta name="citation_firstpage" content="100">
      <meta name="citation_lastpage" content="110">
      <meta name="citation_doi" content="doi:10.1234/abc.5">
      </head><body></body></html>`
    const page = readPageMetadata(html)
    expect(pageDoi(page)).toBe('10.1234/abc.5')
    const item = pageToCsl(page, 'https://example.org/a', new Date(2026, 0, 2))
    expect(item).toMatchObject({
      type: 'article-journal',
      title: 'Deep & Wide',
      'container-title': 'J. Things',
      volume: '12',
      page: '100-110',
      issued: { 'date-parts': [[2021, 4, 5]] },
      accessed: { 'date-parts': [[2026, 1, 2]] },
    })
    expect(item.author).toEqual([
      { family: 'Smith', given: 'Ann' },
      { given: 'Bob', family: 'Jones' },
    ])
  })

  it('falls back to JSON-LD and Open Graph for news pages', () => {
    const html = `<head><meta property="og:title" content="Big News">
      <meta property="og:site_name" content="The Paper">
      <link rel="canonical" href="https://paper.example/big-news">
      <script type="application/ld+json">{"@type":"NewsArticle","headline":"Big News","author":[{"@type":"Person","name":"Cara Diaz"}],"datePublished":"2025-11-03T10:00:00Z"}</script></head>`
    const item = pageToCsl(
      readPageMetadata(html),
      'https://paper.example/x?utm=1',
    )
    expect(item).toMatchObject({
      type: 'webpage',
      title: 'Big News',
      'container-title': 'The Paper',
      URL: 'https://paper.example/big-news',
      author: [{ given: 'Cara', family: 'Diaz' }],
      issued: { 'date-parts': [[2025, 11, 3]] },
    })
  })

  it('normalises Crossref CSL (types, noise fields)', () => {
    const item = normalizeCsl(
      {
        type: 'journal-article',
        title: ['T'],
        source: 'Crossref',
        reference: [1, 2],
        DOI: '10.1/x',
      },
      '10.1/x',
    )
    expect(item.type).toBe('article-journal')
    expect(item.title).toBe('T')
    expect(item.source).toBeUndefined()
    expect(item.reference).toBeUndefined()
  })
})

describe('formatting', () => {
  it('formats with the bundled CSL styles offline', () => {
    const apa = formatWithCsl(ARTICLE, 'apa')
    expect(apa.entry).toBe(
      'Kucsko, G., & Maurer, P. C. (2013). Nanometre-scale thermometry in a living cell. Nature, 500(7460), 54–58. https://doi.org/10.1038/nature12373',
    )
    expect(apa.inText).toBe('(Kucsko & Maurer, 2013)')
    expect(formatWithCsl(ARTICLE, 'mla').entry).toContain(
      '“Nanometre-Scale Thermometry in a Living Cell.” Nature, vol. 500, no. 7460',
    )
    expect(formatWithCsl(ARTICLE, 'chicago').entry).toContain(
      'Nature 500, no. 7460 (2013): 54–58.',
    )
    expect(formatWithCsl(ARTICLE, 'acs').entry).toContain(
      'Nature 2013, 500 (7460), 54–58.',
    )
    expect(formatWithCsl(ARTICLE, 'apa', 'html').entry).toContain(
      '<i>Nature</i>',
    )
  })

  it('writes BibTeX with escaping and a stable key', () => {
    const bib = toBibtex({ ...ARTICLE, title: 'Heat & light: 100% of_it' })
    expect(bibtexKey(ARTICLE)).toBe('kucsko2013nanometrescale')
    expect(bib).toContain('@article{kucsko2013heat,')
    expect(bib).toContain('title = {{Heat \\& light: 100\\% of\\_it}}')
    expect(bib).toContain('author = {Kucsko, G. and Maurer, P. C.}')
    expect(bib).toContain('pages = {54--58}')
    expect(bib).toContain('journal = {Nature}')
  })
})

describe('network guard', () => {
  it('treats loopback, private and link-local addresses as private', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '192.168.0.1',
      '172.20.0.1',
      '169.254.169.254',
      '::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a00:1',
      '::ffff:0:7f00:1',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '64:ff9b:1::7f00:1',
      'fec0::1',
      '0.0.0.0',
    ]) {
      expect(isPrivateAddress(address)).toBe(true)
    }
    expect(isPrivateAddress('93.184.216.34')).toBe(false)
    expect(isPrivateAddress('2606:4700::1111')).toBe(false)
    expect(isPrivateAddress('::ffff:808:808')).toBe(false)
    expect(isPrivateAddress('64:ff9b::808:808')).toBe(false)
  })
})
