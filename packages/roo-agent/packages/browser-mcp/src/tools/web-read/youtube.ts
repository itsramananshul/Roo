import type { Extracted } from './html-extract'

/** Seconds of speech grouped under one timestamp. */
const PARAGRAPH_SECONDS = 30
const DESCRIPTION_CHARS = 5_000

export interface TranscriptSegment {
  startMs: number
  text: string
}

export interface YoutubeProbe {
  videoId: string | null
  title: string
  author: string
  description: string
  lengthSeconds: string | null
  tracks: { lang: string; name: string; kind: string }[]
  chosen: { lang: string; name: string; kind: string } | null
  attempts: {
    label: string
    status?: number
    length?: number
    error?: string
  }[]
  body?: string
  format?: 'json3' | 'innertube' | 'panel'
}

export function isYoutubeWatchUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.hostname === 'youtu.be') return url.pathname.length > 1
    if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return false
    return (
      (url.pathname === '/watch' && url.searchParams.has('v')) ||
      /^\/(shorts|live)\/[\w-]{6,}/.test(url.pathname)
    )
  } catch {
    return false
  }
}

/**
 * In-page probe: reads the player response, then fetches captions from the
 * page's own origin (same requests the YouTube player makes). Order: timedtext
 * URLs the player already used (they carry its proof-of-origin token), the
 * caption track baseUrl, the transcript panel's get_transcript endpoint, and
 * finally the page's own "Show transcript" panel (what a user would open).
 */
export function youtubeProbeExpression(language?: string): string {
  return `(async () => {
    const out = { videoId: null, title: '', author: '', description: '', lengthSeconds: null, tracks: [], chosen: null, attempts: [] };
    const query = new URLSearchParams(location.search);
    const urlId = query.get('v') || (location.pathname.match(/^\\/(?:shorts|live)\\/([\\w-]{6,})/) || [])[1] || null;
    let pr = null;
    try { const player = document.querySelector('#movie_player'); pr = player && player.getPlayerResponse ? player.getPlayerResponse() : null; } catch {}
    const matches = (candidate) => candidate && (!urlId || !candidate.videoDetails || candidate.videoDetails.videoId === urlId);
    if (!matches(pr)) pr = matches(window.ytInitialPlayerResponse) ? window.ytInitialPlayerResponse : null;
    const tryFetch = async (label, url, init) => {
      try {
        const response = await fetch(url, init || { credentials: 'include' });
        const text = await response.text();
        out.attempts.push({ label, status: response.status, length: text.length });
        return response.ok ? text : '';
      } catch (error) {
        out.attempts.push({ label, error: String(error && error.message || error) });
        return '';
      }
    };
    if (!pr) {
      const html = await tryFetch('watch-page', location.href);
      const match = html.match(/ytInitialPlayerResponse\\s*=\\s*(\\{.+?\\});\\s*(?:var\\s|<\\/script)/s);
      if (match) { try { pr = JSON.parse(match[1]); } catch {} }
    }
    const details = (pr && pr.videoDetails) || {};
    out.videoId = details.videoId || urlId;
    out.title = details.title || '';
    out.author = details.author || '';
    out.description = details.shortDescription || '';
    out.lengthSeconds = details.lengthSeconds || null;
    const tracks = (pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer && pr.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
    const nameOf = (t) => (t.name && (t.name.simpleText || (t.name.runs || []).map((r) => r.text).join(''))) || t.languageCode;
    out.tracks = tracks.map((t) => ({ lang: t.languageCode, name: nameOf(t), kind: t.kind || '' }));
    const wanted = ${JSON.stringify((language ?? '').trim().toLowerCase())};
    const baseLang = (code) => String(code || '').toLowerCase().split(/[-_]/)[0];
    const matchesWanted = (t, exact) => {
      if (!wanted) return false;
      const code = String(t.languageCode || '').toLowerCase();
      return exact ? code === wanted : code === wanted || baseLang(code) === baseLang(wanted);
    };
    const pref = (document.documentElement.lang || navigator.language || 'en').slice(0, 2).toLowerCase();
    const pick = (wanted && (tracks.find((t) => t.kind !== 'asr' && matchesWanted(t, true))
      || tracks.find((t) => matchesWanted(t, true))
      || tracks.find((t) => t.kind !== 'asr' && matchesWanted(t, false))
      || tracks.find((t) => matchesWanted(t, false))))
      || tracks.find((t) => t.kind !== 'asr' && t.languageCode.startsWith(pref))
      || tracks.find((t) => t.kind !== 'asr' && t.languageCode.startsWith('en'))
      || tracks.find((t) => t.languageCode.startsWith(pref))
      || tracks.find((t) => t.languageCode.startsWith('en'))
      || tracks[0];
    if (pick) out.chosen = { lang: pick.languageCode, name: nameOf(pick), kind: pick.kind || '' };
    const used = performance.getEntriesByType('resource').map((e) => e.name)
      .filter((name) => name.includes('/api/timedtext') && (!out.videoId || name.includes('v=' + out.videoId)));
    for (const raw of used.reverse().slice(0, 2)) {
      const url = new URL(raw); url.searchParams.set('fmt', 'json3');
      const body = await tryFetch('player-timedtext', url.href);
      if (body.trim()) { out.body = body; out.format = 'json3'; return out; }
    }
    if (pick && pick.baseUrl) {
      const url = new URL(pick.baseUrl, location.origin); url.searchParams.set('fmt', 'json3');
      const body = await tryFetch('caption-track', url.href);
      if (body.trim()) { out.body = body; out.format = 'json3'; return out; }
    }
    const findParams = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 40) return null;
      if (node.getTranscriptEndpoint && node.getTranscriptEndpoint.params) return node.getTranscriptEndpoint.params;
      for (const key of Object.keys(node)) { const found = findParams(node[key], depth + 1); if (found) return found; }
      return null;
    };
    const params = findParams(window.ytInitialData, 0);
    const cfg = window.ytcfg && window.ytcfg.get ? window.ytcfg : null;
    if (params && cfg) {
      const body = await tryFetch('get_transcript', '/youtubei/v1/get_transcript?prettyPrint=false', {
        method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ context: cfg.get('INNERTUBE_CONTEXT'), params }),
      });
      if (body.trim()) { out.body = body; out.format = 'innertube'; return out; }
    }
    if (tracks.length) {
      // Last resort: open the page's own "Show transcript" panel and read it.
      const segmentSelector = 'transcript-segment-view-model, ytd-transcript-segment-renderer';
      const opener = document.querySelector('ytd-video-description-transcript-section-renderer button')
        || [...document.querySelectorAll('button')].find((b) => /^show transcript$/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
      const alreadyOpen = Boolean(document.querySelector(segmentSelector));
      if (opener && !alreadyOpen) opener.click();
      for (let i = 0; opener && i < 30 && !document.querySelector(segmentSelector); i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const segments = [...document.querySelectorAll(segmentSelector)].map((segment) => {
        const stamp = segment.querySelector('.ytwTranscriptSegmentViewModelTimestamp, .segment-timestamp');
        const text = segment.querySelector('span[role="text"], .segment-text');
        return { t: stamp ? stamp.textContent.trim() : '', text: text ? text.textContent : segment.textContent };
      });
      out.attempts.push({ label: 'transcript-panel', length: segments.length });
      if (opener && !alreadyOpen) {
        const closer = [...document.querySelectorAll('button')].find((b) => /^close transcript$/i.test((b.getAttribute('aria-label') || '').trim()));
        if (closer) closer.click();
      }
      if (segments.length) { out.body = JSON.stringify({ panel: segments }); out.format = 'panel'; return out; }
    }
    return out;
  })()`
}

/** "1:02:03" / "2:03" to milliseconds; unknown formats read as 0. */
function clockToMs(clock: string): number {
  const parts = clock.trim().split(':').map(Number)
  if (parts.length < 2 || parts.some((part) => !Number.isFinite(part))) return 0
  return parts.reduce((total, part) => total * 60 + part, 0) * 1000
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Parses json3, timedtext XML (srv1/srv3) or innertube get_transcript bodies. */
export function parseTranscript(body: string): TranscriptSegment[] {
  const trimmed = body.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('{')) {
    let data: unknown
    try {
      data = JSON.parse(trimmed)
    } catch {
      return []
    }
    const panel = (data as { panel?: { t?: string; text?: string }[] }).panel
    if (Array.isArray(panel)) {
      return panel
        .map((segment) => ({
          startMs: clockToMs(segment.t ?? ''),
          text: (segment.text ?? '').replace(/\s+/g, ' ').trim(),
        }))
        .filter((segment) => segment.text)
    }
    const json3 = data as {
      events?: { tStartMs?: number; segs?: { utf8?: string }[] }[]
    }
    if (Array.isArray(json3.events)) {
      return json3.events
        .filter((event) => Array.isArray(event.segs))
        .map((event) => ({
          startMs: event.tStartMs ?? 0,
          text: (event.segs ?? [])
            .map((seg) => seg.utf8 ?? '')
            .join('')
            .replace(/\s+/g, ' ')
            .trim(),
        }))
        .filter((segment) => segment.text)
    }
    const segments: TranscriptSegment[] = []
    const visit = (node: unknown, depth: number) => {
      if (!node || typeof node !== 'object' || depth > 60) return
      const record = node as Record<string, unknown>
      const renderer = record.transcriptSegmentRenderer as
        | { startMs?: string; snippet?: { runs?: { text?: string }[] } }
        | undefined
      if (renderer) {
        const text = (renderer.snippet?.runs ?? [])
          .map((run) => run.text ?? '')
          .join('')
          .replace(/\s+/g, ' ')
          .trim()
        if (text)
          segments.push({ startMs: Number(renderer.startMs ?? 0), text })
        return
      }
      for (const value of Object.values(record)) visit(value, depth + 1)
    }
    visit(data, 0)
    return segments
  }
  const segments: TranscriptSegment[] = []
  const pattern = /<(text|p)\b([^>]*)>([\s\S]*?)<\/\1>/g
  for (const match of trimmed.matchAll(pattern)) {
    const attrs = match[2] ?? ''
    const start = /\bstart="([\d.]+)"/.exec(attrs)
    const t = /\bt="(\d+)"/.exec(attrs)
    const startMs = start
      ? Math.round(Number(start[1]) * 1000)
      : t
        ? Number(t[1])
        : 0
    const text = decodeEntities((match[3] ?? '').replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim()
    if (text) segments.push({ startMs, text })
  }
  return segments
}

function formatTimestamp(ms: number): string {
  const total = Math.floor(ms / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

function transcriptToParagraphs(segments: TranscriptSegment[]): string {
  const paragraphs: string[] = []
  let current: string[] = []
  let startMs = 0
  for (const segment of segments) {
    if (current.length === 0) startMs = segment.startMs
    current.push(segment.text)
    if (segment.startMs - startMs >= PARAGRAPH_SECONDS * 1000) {
      paragraphs.push(`[${formatTimestamp(startMs)}] ${current.join(' ')}`)
      current = []
    }
  }
  if (current.length) {
    paragraphs.push(`[${formatTimestamp(startMs)}] ${current.join(' ')}`)
  }
  return paragraphs.join('\n\n')
}

/** Builds the YouTube result; null when there is no transcript to return. */
export function youtubeToMarkdown(probe: YoutubeProbe): Extracted | null {
  const segments = probe.body ? parseTranscript(probe.body) : []
  if (segments.length === 0) return null
  const length = probe.lengthSeconds
    ? formatTimestamp(Number(probe.lengthSeconds) * 1000)
    : ''
  const track = probe.chosen
    ? `${probe.chosen.name}${probe.chosen.kind === 'asr' ? ', auto-generated' : ''}`
    : 'captions'
  const description = probe.description.trim()
  const lines = [
    `# ${probe.title || 'YouTube video'}`,
    [probe.author && `Channel: ${probe.author}`, length && `Length: ${length}`]
      .filter(Boolean)
      .join(' · '),
  ]
  if (description) {
    lines.push(
      '',
      '## Description',
      '',
      description.length > DESCRIPTION_CHARS
        ? `${description.slice(0, DESCRIPTION_CHARS)}…`
        : description,
    )
  }
  lines.push(
    '',
    `## Transcript (${track})`,
    '',
    transcriptToParagraphs(segments),
  )
  return {
    extractor: `youtube-transcript:${probe.format ?? 'json3'}`,
    title: probe.title,
    author: probe.author,
    markdown: lines.join('\n'),
  }
}
