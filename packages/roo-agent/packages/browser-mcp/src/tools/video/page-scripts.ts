/**
 * In-page halves of the `video` tool, as expression strings for
 * Runtime.evaluate (the same pattern as web-read/youtube.ts).
 *
 * Every expression starts from MEDIA_PRELUDE, which lists the page's
 * <video>/<audio> elements in a fixed order: the top document, open shadow
 * roots, then same-origin frames depth-first. A media `index` from `info`
 * therefore names the same element in a later call as long as the page did
 * not add or remove players in between. Cross-origin frames cannot be
 * reached from here; they are listed as embeds with their URL.
 *
 * Long work (decoding, recording) keeps its state on the page's window under
 * Symbol.for keys, so a later evaluate can poll it, pull the audio out in
 * slices, and release it. Nothing is sent anywhere by these scripts: audio
 * and images come back to Roo through CDP only.
 */

/** Sample rate of the PCM the page hands back; what speech engines expect. */
export const PCM_SAMPLE_RATE = 16_000

/** How long a player may take to start before its stream counts as stalled. */
const PLAY_START_MS = 20_000

/** Window keys for state that spans several evaluate calls. */
const PCM_KEY = "Symbol.for('roo.video.pcm')"
const FILE_KEY = "Symbol.for('roo.video.file')"
const RECORDER_KEY = "Symbol.for('roo.video.recorder')"
const CAPTURE_KEY = "Symbol.for('roo.video.capture')"
const CLIP_KEY = "Symbol.for('roo.video.clip')"
const CLIP_BYTES_KEY = "Symbol.for('roo.video.clipBytes')"

const MEDIA_PRELUDE = `
  const rooEmbedHost = /(^|\\.)(youtube\\.com|youtube-nocookie\\.com|youtu\\.be|vimeo\\.com|dailymotion\\.com|dai\\.ly|wistia\\.(com|net)|jwplayer\\.com|jwplatform\\.com|brightcove\\.(net|com)|twitch\\.tv|loom\\.com|streamable\\.com|vidyard\\.com|kaltura\\.com|ted\\.com|tiktok\\.com|facebook\\.com|instagram\\.com|bilibili\\.com|rumble\\.com|spotify\\.com|soundcloud\\.com)$/i;
  const rooFindMedia = () => {
    const media = [];
    const embeds = [];
    const visit = (doc, offset, frameUrl, depth) => {
      const walk = (root) => {
        for (const el of root.querySelectorAll('video, audio')) media.push({ el, offset, frameUrl });
        for (const host of root.querySelectorAll('*')) if (host.shadowRoot) walk(host.shadowRoot);
      };
      walk(doc);
      if (depth >= 4) return;
      for (const frame of doc.querySelectorAll('iframe, frame')) {
        let child = null;
        try { child = frame.contentDocument; } catch {}
        const rect = frame.getBoundingClientRect();
        const childOffset = { x: offset.x + rect.left + frame.clientLeft, y: offset.y + rect.top + frame.clientTop };
        if (child && child.documentElement) {
          visit(child, childOffset, frame.src || frameUrl, depth + 1);
          continue;
        }
        const src = frame.src || '';
        let host = '';
        try { host = new URL(src).hostname; } catch { continue; }
        if (!/^https?:/i.test(src)) continue;
        const allow = (frame.getAttribute('allow') || '') + ' ' + (frame.hasAttribute('allowfullscreen') ? 'fullscreen' : '');
        const playerLike = /autoplay|picture-in-picture|encrypted-media|fullscreen/i.test(allow) && rect.width >= 200 && rect.height >= 100;
        if (rooEmbedHost.test(host) || playerLike) {
          embeds.push({ url: src, host, title: frame.title || '', width: Math.round(rect.width), height: Math.round(rect.height) });
        }
      }
    };
    visit(document, { x: 0, y: 0 }, '', 0);
    return { media, embeds };
  };
  const rooPick = (index) => {
    const { media } = rooFindMedia();
    const entry = media[index];
    if (!entry) throw new Error('No media element ' + index + ' on this page (it has ' + media.length + '). Call video action="info" again.');
    return entry;
  };
  const rooWait = (el, name, ms) => new Promise((resolve) => {
    const timer = setTimeout(() => { el.removeEventListener(name, done); resolve(false); }, ms);
    const done = () => { clearTimeout(timer); resolve(true); };
    el.addEventListener(name, done, { once: true });
  });
  // A looping element never ends, and jumps back before anyone sees its last
  // moment: it plays once while recorded. The end is kept, because a page can
  // start it over by itself.
  const rooPlayOnce = (state) => {
    state.v.loop = false;
    state.onEnd = () => { state.endTime ??= state.v.currentTime; };
    state.v.addEventListener('ended', state.onEnd);
  };
  // play() does not settle while no data arrives: true once it plays, false
  // when it is still waiting after ms, an error when the page refuses.
  const rooPlay = (el, ms) => Promise.race([
    el.play().then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
  const rooPutBack = async (v, saved) => {
    v.pause();
    v.loop = saved.loop;
    v.playbackRate = saved.playbackRate;
    v.muted = saved.muted;
    if (Number.isFinite(v.duration)) { v.currentTime = saved.currentTime; await rooWait(v, 'seeked', 10000); }
    if (saved.paused) return true;
    try { await rooPlay(v, 3000); return true; } catch { return false; }
  };
  const rooTime = (value) => Number.isFinite(value) ? value : (value === Infinity ? 'live' : null);
`

/**
 * Lists media elements and video embeds with what `info` reports. A blob:
 * source is probed with fetch(): a Blob URL can be fetched by its page, a
 * MediaSource URL cannot, which is how the two are told apart.
 */
export function mediaInfoExpression(): string {
  return `(async () => {
    ${MEDIA_PRELUDE}
    const { media, embeds } = rooFindMedia();
    const items = [];
    for (let index = 0; index < media.length; index++) {
      const { el: v, offset, frameUrl } = media[index];
      const rect = v.getBoundingClientRect();
      const src = v.currentSrc || v.src || (v.querySelector('source') ? v.querySelector('source').src : '') || '';
      let source = 'none';
      if (v.srcObject) source = 'stream';
      else if (src.startsWith('blob:')) {
        source = 'mse';
        try { const r = await fetch(src); source = 'blob'; r.body && r.body.cancel(); } catch {}
      } else if (/\\.m3u8($|[?#])/i.test(src)) source = 'hls';
      else if (src) source = 'url';
      const trackEls = [...v.querySelectorAll('track')];
      const tracks = [...v.textTracks].map((t) => {
        const el = trackEls.find((te) => te.track === t);
        return { kind: t.kind, label: t.label, language: t.language, mode: t.mode, cues: t.cues ? t.cues.length : null, src: el ? el.src : '', isDefault: el ? el.default : false };
      });
      items.push({
        index,
        tag: v.tagName.toLowerCase(),
        frameUrl: frameUrl || undefined,
        title: v.getAttribute('aria-label') || v.getAttribute('title') || '',
        src: src.startsWith('data:') ? src.slice(0, 40) + '…' : src.slice(0, 500),
        source,
        drm: Boolean(v.mediaKeys),
        duration: rooTime(v.duration),
        currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
        paused: v.paused,
        ended: v.ended,
        muted: v.muted,
        playbackRate: v.playbackRate,
        readyState: v.readyState,
        networkState: v.networkState,
        videoWidth: v.videoWidth || 0,
        videoHeight: v.videoHeight || 0,
        rect: { x: rect.left + offset.x, y: rect.top + offset.y, width: rect.width, height: rect.height },
        error: v.error ? (v.error.message || ('code ' + v.error.code)) : undefined,
        tracks,
      });
    }
    return {
      url: location.href,
      title: document.title,
      lang: document.documentElement.lang || '',
      visibility: document.visibilityState,
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY, dpr: devicePixelRatio },
      media: items,
      embeds,
    };
  })()`
}

/**
 * A page never shown since it opened has its media loading held back by
 * Chromium until it becomes visible, unless the frame has played media
 * before. Playing a tiny canvas MediaStream (which is never held back) counts
 * as having played, and `load()` then restarts the held element. Only used for
 * elements that have loaded nothing yet, and never on MediaSource players,
 * whose page code owns the source and would lose it on load().
 */
export function unlockMediaLoadExpression(index: number): string {
  return `(async () => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${index});
    if (v.readyState > 0) return { state: 'loaded', readyState: v.readyState };
    const src = v.currentSrc || v.src || '';
    if (v.srcObject || !(src || v.querySelector('source'))) return { state: 'no-source' };
    if (src.startsWith('blob:')) {
      try { const r = await fetch(src); r.body && r.body.cancel(); } catch { return { state: 'mse' }; }
    }
    const canvas = document.createElement('canvas');
    canvas.width = 2; canvas.height = 2;
    canvas.getContext('2d').fillRect(0, 0, 2, 2);
    const stream = canvas.captureStream(1);
    const probe = document.createElement('video');
    probe.muted = true;
    probe.srcObject = stream;
    try { await Promise.race([probe.play(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))]); } catch {}
    probe.pause();
    probe.srcObject = null;
    stream.getTracks().forEach((track) => track.stop());
    v.load();
    const ok = v.readyState > 0 || await rooWait(v, 'loadedmetadata', 8000);
    return { state: ok ? 'unlocked' : 'still-waiting', readyState: v.readyState };
  })()`
}

/** Playback state to put back after frames or recording. */
export interface PlaybackState {
  currentTime: number
  paused: boolean
  muted: boolean
  playbackRate: number
}

export function readPlaybackStateExpression(index: number): string {
  return `(() => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${index});
    return { currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0, paused: v.paused, muted: v.muted, playbackRate: v.playbackRate };
  })()`
}

/** Puts back time, mute, rate and play state; `play()` may be refused by autoplay rules. */
export function restorePlaybackStateExpression(
  index: number,
  state: PlaybackState,
): string {
  return `(async () => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${index});
    const state = ${JSON.stringify(state)};
    v.pause();
    v.playbackRate = state.playbackRate;
    v.muted = state.muted;
    if (Number.isFinite(v.duration) && Math.abs(v.currentTime - state.currentTime) > 0.01) {
      v.currentTime = state.currentTime;
      await rooWait(v, 'seeked', 10000);
    }
    let resumed = true;
    if (!state.paused) { try { await v.play(); } catch { resumed = false; } }
    return { currentTime: v.currentTime, paused: v.paused, resumed };
  })()`
}

export interface FrameGrab {
  /** Media time the frame shows. */
  time: number
  seeked: boolean
  /** Grid of luma values (0-255; 16x9 unless asked), for scene changes and black frames. */
  signature?: number[]
  /** JPEG, base64, when asked for and the canvas was readable. */
  jpeg?: string
  width?: number
  height?: number
  /** The canvas was tainted (cross-origin media): capture the screen instead. */
  tainted?: boolean
  error?: string
}

/**
 * Seeks the element and draws the decoded frame into a canvas. The canvas
 * sees the frame itself at its own resolution, with no player controls or
 * overlays, and works in a background tab, where requestVideoFrameCallback
 * may never fire: `seeked` plus readyState >= HAVE_CURRENT_DATA is what
 * guarantees the frame is decoded.
 */
export function grabFrameExpression(input: {
  index: number
  time: number | null
  image: boolean
  maxEdge: number
  quality: number
  /** Signature grid; 16x9 by default, finer for slide changes. */
  grid?: { width: number; height: number }
}): string {
  const gw = input.grid?.width ?? 16
  const gh = input.grid?.height ?? 9
  return `(async () => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${input.index});
    const target = ${input.time === null ? 'null' : input.time};
    let seeked = true;
    if (target !== null && !v.paused) v.pause();
    if (target !== null && Math.abs(v.currentTime - target) > 0.001) {
      v.currentTime = target;
      seeked = await rooWait(v, 'seeked', 15000);
    }
    for (let i = 0; i < 30 && v.readyState < 2; i++) await new Promise((r) => setTimeout(r, 100));
    if (!seeked) return { time: v.currentTime, seeked: false };
    if (document.visibilityState === 'visible' && v.requestVideoFrameCallback) {
      await Promise.race([new Promise((r) => v.requestVideoFrameCallback(() => r())), new Promise((r) => setTimeout(r, 250))]);
    }
    const out = { time: v.currentTime, seeked };
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) { out.error = v.tagName === 'AUDIO' ? 'audio element has no picture' : 'no decoded frame (readyState ' + v.readyState + ')'; return out; }
    const tiny = document.createElement('canvas');
    tiny.width = ${gw}; tiny.height = ${gh};
    const tg = tiny.getContext('2d', { willReadFrequently: true });
    tg.drawImage(v, 0, 0, ${gw}, ${gh});
    let data;
    try { data = tg.getImageData(0, 0, ${gw}, ${gh}).data; } catch { out.tainted = true; return out; }
    const signature = [];
    for (let i = 0; i < data.length; i += 4) signature.push(Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]));
    out.signature = signature;
    if (${input.image}) {
      const scale = Math.min(1, ${input.maxEdge} / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
      out.jpeg = canvas.toDataURL('image/jpeg', ${input.quality}).slice('data:image/jpeg;base64,'.length);
      out.width = canvas.width;
      out.height = canvas.height;
    }
    return out;
  })()`
}

/** The element's box in top-level page coordinates, for a screen capture. */
export function elementBoxExpression(index: number): string {
  return `(() => {
    ${MEDIA_PRELUDE}
    const { el: v, offset } = rooPick(${index});
    const rect = v.getBoundingClientRect();
    return { x: rect.left + offset.x, y: rect.top + offset.y, width: rect.width, height: rect.height, scrollX, scrollY, viewportWidth: innerWidth, viewportHeight: innerHeight };
  })()`
}

/**
 * Shows or hides the element's native controls; returns the previous value.
 * Screen captures hide them for a moment so the bar is not in the picture.
 */
export function setControlsExpression(index: number, show: boolean): string {
  return `(() => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${index});
    const previous = v.controls;
    v.controls = ${show};
    return previous;
  })()`
}

export interface TextTrackRead {
  tracks: {
    kind: string
    label: string
    language: string
    src: string
    cues: number | null
  }[]
  chosen: number | null
  cues: { start: number; end: number; text: string }[]
  /** The chosen <track> failed to load (often a cross-origin file). */
  loadError?: boolean
}

/**
 * Reads a caption track's cues. A disabled track loads no cues, so it is set
 * to 'hidden' (loaded, not drawn), read, and set back.
 */
export function readTextTrackExpression(
  index: number,
  language: string | undefined,
): string {
  return `(async () => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${index});
    const wanted = ${JSON.stringify((language ?? '').trim().toLowerCase())};
    const trackEls = [...v.querySelectorAll('track')];
    const all = [...v.textTracks];
    const tracks = all.map((t) => {
      const el = trackEls.find((te) => te.track === t);
      return { kind: t.kind, label: t.label, language: t.language, src: el ? el.src : '', cues: t.cues ? t.cues.length : null };
    });
    const usable = all.filter((t) => t.kind === 'captions' || t.kind === 'subtitles' || !t.kind);
    const pageLang = (document.documentElement.lang || navigator.language || '').slice(0, 2).toLowerCase();
    const baseLang = (tag) => String(tag || '').toLowerCase().split(/[-_]/)[0];
    const matchesWanted = (t, exact) => {
      if (!wanted) return false;
      const code = String(t.language || '').toLowerCase();
      return exact ? code === wanted : code === wanted || baseLang(code) === baseLang(wanted);
    };
    const isDefault = (t) => { const el = trackEls.find((te) => te.track === t); return Boolean(el && el.default); };
    const pick = (wanted && (usable.find((t) => matchesWanted(t, true)) || usable.find((t) => matchesWanted(t, false))))
      || usable.find((t) => t.mode === 'showing')
      || usable.find(isDefault)
      || (pageLang && usable.find((t) => (t.language || '').toLowerCase().startsWith(pageLang)))
      || usable[0];
    if (!pick) return { tracks, chosen: null, cues: [] };
    const el = trackEls.find((te) => te.track === pick);
    const previous = pick.mode;
    if (pick.mode === 'disabled') pick.mode = 'hidden';
    let loadError = false;
    for (let i = 0; i < 50; i++) {
      if (el) {
        if (el.readyState === 2) break;
        if (el.readyState === 3) { loadError = true; break; }
      } else if (pick.cues && pick.cues.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const cues = pick.cues ? [...pick.cues].map((c) => ({ start: c.startTime, end: c.endTime, text: typeof c.text === 'string' ? c.text : '' })) : [];
    if (previous === 'disabled') pick.mode = 'disabled';
    return { tracks, chosen: all.indexOf(pick), cues, loadError: loadError || undefined };
  })()`
}

/**
 * Caption files of one player: its <track> sources, links to .vtt/.srt files,
 * and caption requests a custom player made (from the Resource Timing
 * buffer). YouTube's own timedtext is left to its extractor.
 *
 * With several players on the page, a link counts for the only player in the
 * smallest part of the page around it, and a request, which says nothing
 * about its player, is left out: no captions are better than another video's.
 */
export function discoverCaptionFilesExpression(index: number): string {
  return `(() => {
    ${MEDIA_PRELUDE}
    const urls = [];
    const add = (raw) => { try { const u = new URL(raw, location.href).href; if (/^https?:/i.test(u) && !urls.includes(u)) urls.push(u); } catch {} };
    const { el: v } = rooPick(${index});
    const isText = (t) => t.kind !== 'metadata' && t.kind !== 'chapters';
    const tracks = [...v.querySelectorAll('track')].filter((t) => t.src);
    for (const t of tracks) if (isText(t)) add(t.src);
    const all = rooFindMedia().media.map(({ el }) => el);
    // Files known to be something else: another player's, or not speech.
    const taken = new Set(tracks.filter((t) => !isText(t)).map((t) => t.src));
    for (const el of all) if (el !== v) for (const t of el.querySelectorAll('track')) if (t.src) taken.add(t.src);
    // Players that could have captions too: not empty ones, silent background
    // loops, or sounds next to a video.
    const others = all.filter((el) => el !== v
      && (el.currentSrc || el.src || el.srcObject || el.querySelector('source'))
      && !(el.muted && el.loop)
      && !(v.tagName === 'VIDEO' && el.tagName === 'AUDIO'));
    const isOurs = (link) => {
      if (others.length === 0) return true;
      for (let part = link.parentElement; part; part = part.parentElement) {
        if (others.some((el) => part.contains(el))) return false;
        if (part.contains(v)) return true;
      }
      return false;
    };
    const captionUrl = /\\.(vtt|srt)($|[?#])|[?&](fmt|format)=(vtt|srt|webvtt)\\b/i;
    for (const a of document.querySelectorAll('a[href]')) if (captionUrl.test(a.href) && !taken.has(a.href) && isOurs(a)) add(a.href);
    if (others.length === 0) for (const entry of performance.getEntriesByType('resource')) {
      if (captionUrl.test(entry.name) && !taken.has(entry.name) && !entry.name.includes('/api/timedtext')) add(entry.name);
    }
    return urls.slice(0, 20);
  })()`
}

export interface DecodeResult {
  ok: boolean
  /** PCM samples now held on the page (all channels, interleaved), ready to pull. */
  samples?: number
  /** Whole-file duration in seconds. */
  duration?: number
  bytes?: number
  error?: string
  /** The fetch itself failed (CORS, network), not the decode. */
  fetchFailed?: boolean
}

/**
 * Hands the page one part of a file, for decodeAudioExpression to read. The
 * page's own scripts can read it too: only for a blank tab Roo opened.
 */
export function pushFileExpression(base64: string, first: boolean): string {
  return `(() => {
    const binary = atob(${JSON.stringify(base64)});
    const part = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) part[i] = binary.charCodeAt(i);
    if (${first}) window[${FILE_KEY}] = [];
    window[${FILE_KEY}].push(part);
    return true;
  })()`
}

/**
 * Fetches a media file with the page's session and decodes its audio
 * faster than real time with Web Audio. An OfflineAudioContext at 16 kHz
 * makes decodeAudioData resample on the way in; channels are mixed to mono
 * and the [from, to) range is kept as 16-bit PCM on the window until pulled.
 */
export function decodeAudioExpression(input: {
  /** null reads what pushFileExpression handed over instead. */
  url: string | null
  from: number
  to: number | null
  maxBytes: number
  /** Output rate; PCM_SAMPLE_RATE (speech) by default. */
  sampleRate?: number
  /** 1 mixes to mono (default); 2 keeps stereo, interleaved. */
  channels?: 1 | 2
}): string {
  const rate = input.sampleRate ?? PCM_SAMPLE_RATE
  const source =
    input.url === null
      ? `new Response(new Blob((window[${FILE_KEY}] || []).splice(0)))`
      : `await fetch(${JSON.stringify(input.url)}, { credentials: 'include' })`
  const outChannels = input.channels ?? 1
  return `(async () => {
    let response;
    try {
      response = ${source};
    } catch (error) {
      return { ok: false, fetchFailed: true, error: String((error && error.message) || error) };
    }
    if (!response.ok) return { ok: false, fetchFailed: true, error: 'HTTP ' + response.status };
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > ${input.maxBytes}) { response.body && response.body.cancel(); return { ok: false, bytes: declared, error: 'too large' }; }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > ${input.maxBytes}) return { ok: false, bytes: buffer.byteLength, error: 'too large' };
    let audio;
    try {
      audio = await new OfflineAudioContext(1, 1, ${rate}).decodeAudioData(buffer);
    } catch (error) {
      return { ok: false, bytes: buffer.byteLength, error: 'undecodable: ' + String((error && error.message) || error) };
    }
    const rate = audio.sampleRate;
    const start = Math.min(audio.length, Math.max(0, Math.floor(${input.from} * rate)));
    const end = ${input.to === null ? 'audio.length' : `Math.min(audio.length, Math.ceil(${input.to} * rate))`};
    const channels = [];
    for (let c = 0; c < audio.numberOfChannels; c++) channels.push(audio.getChannelData(c));
    const out = ${outChannels};
    const frames = Math.max(0, end - start);
    const pcm = new Int16Array(frames * out);
    const put = (at, s) => { pcm[at] = s <= -1 ? -32768 : s >= 1 ? 32767 : Math.round(s * 32767); };
    for (let i = 0; i < frames; i++) {
      if (out === 2) {
        const left = channels[0], right = channels[1] || channels[0];
        put(2 * i, left[start + i]);
        put(2 * i + 1, right[start + i]);
        continue;
      }
      let sum = 0;
      for (const data of channels) sum += data[start + i];
      put(i, sum / channels.length);
    }
    window[${PCM_KEY}] = pcm;
    return { ok: true, samples: pcm.length, duration: audio.duration, bytes: buffer.byteLength };
  })()`
}

/** One slice of the PCM held on the page, as base64 little-endian int16. */
export function pullPcmExpression(start: number, count: number): string {
  return `(() => {
    const pcm = window[${PCM_KEY}];
    if (!pcm) return null;
    const slice = pcm.subarray(${start}, ${start + count});
    const bytes = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  })()`
}

export function releasePcmExpression(): string {
  return `(() => { delete window[${PCM_KEY}]; return true; })()`
}

export interface RecordStartResult {
  ok: boolean
  error?: string
  /** Why it cannot work at all: DRM, no audio, cross-origin. */
  fatal?: boolean
}

/**
 * Starts recording the element's audio while it plays muted, optionally
 * sped up (Chromium keeps the pitch). captureStream() taps the decoded audio
 * before the element's own mute, so nothing is heard and the capture is not
 * silent. A ScriptProcessor (no worklet module, so page CSP cannot block it)
 * turns it into 16 kHz int16 PCM, noting the element's time for every
 * buffer so the transcript can be timed against the video even if playback
 * stalls. The capture stream is kept per element: a second captureStream()
 * on an element that has ended carries silence in Chromium.
 *
 * The state is on the window from the start, so stopRecordingExpression() can
 * end this script while it still waits for the player.
 */
export function startRecordingExpression(input: {
  index: number
  from: number
  speed: number
  /** PCM rate; PCM_SAMPLE_RATE (speech) by default. */
  sampleRate?: number
}): string {
  const rate = input.sampleRate ?? PCM_SAMPLE_RATE
  return `(async () => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${input.index});
    if (window[${RECORDER_KEY}]) return { ok: false, error: 'a recording is already running on this page' };
    if (v.mediaKeys) return { ok: false, fatal: true, error: 'the video is DRM-protected (Encrypted Media Extensions); browsers do not let pages capture its audio' };
    if (!v.captureStream) return { ok: false, fatal: true, error: 'this browser cannot capture media element audio' };
    const state = { v, chunks: [], marks: [], samples: 0, collecting: false, peak: 0 };
    window[${RECORDER_KEY}] = state;
    const stopped = () => window[${RECORDER_KEY}] !== state;
    const fail = async (error, fatal) => {
      if (!stopped()) {
        delete window[${RECORDER_KEY}];
        if (state.context) state.context.close();
        await rooPutBack(v, state.saved);
      }
      return { ok: false, fatal, error };
    };
    if (v.readyState < 1) await rooWait(v, 'loadedmetadata', 10000);
    if (stopped()) return fail('stopped');
    state.saved = { currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0, paused: v.paused, muted: v.muted, playbackRate: v.playbackRate, loop: v.loop };
    let captures = window[${CAPTURE_KEY}];
    if (!captures) { captures = new WeakMap(); window[${CAPTURE_KEY}] = captures; }
    let stream = captures.get(v);
    if (!stream || stream.getAudioTracks().some((t) => t.readyState === 'ended')) {
      try { stream = v.captureStream(); } catch (error) {
        delete window[${RECORDER_KEY}];
        return { ok: false, fatal: true, error: 'the page does not allow capturing this media (' + String((error && error.message) || error) + '); it is usually cross-origin' };
      }
      captures.set(v, stream);
    }
    v.pause();
    v.muted = true;
    v.playbackRate = ${input.speed};
    if (Number.isFinite(v.duration)) { v.currentTime = ${input.from}; await rooWait(v, 'seeked', 15000); }
    if (stopped()) return fail('stopped');
    const context = new AudioContext({ sampleRate: ${rate} });
    state.context = context;
    try { await context.resume(); } catch {}
    if (stopped()) return fail('stopped');
    let playing = false;
    try { playing = await rooPlay(v, ${PLAY_START_MS}); } catch (error) {
      return fail('the page refused to play the video: ' + String((error && error.message) || error));
    }
    if (!playing) return fail('the video did not start within ${PLAY_START_MS / 1000} s, no data is arriving');
    for (let i = 0; i < 100 && stream.getAudioTracks().length === 0; i++) await new Promise((r) => setTimeout(r, 30));
    if (stopped()) return fail('stopped');
    if (stream.getAudioTracks().length === 0) return fail('the video has no audio track', true);
    const source = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    const processor = context.createScriptProcessor(4096, 1, 1);
    state.source = source;
    state.processor = processor;
    processor.onaudioprocess = (event) => {
      if (!state.collecting || v.paused || v.seeking) return;
      if (state.endTime !== undefined && !v.ended) return;
      const input = event.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const s = input[i];
        const a = s < 0 ? -s : s;
        if (a > state.peak) state.peak = a;
        pcm[i] = s <= -1 ? -32768 : s >= 1 ? 32767 : Math.round(s * 32767);
      }
      state.chunks.push(pcm);
      state.marks.push([state.samples, v.currentTime]);
      state.samples += pcm.length;
    };
    source.connect(processor);
    processor.connect(context.destination);
    // The audio track appears only once playback has started, so the first
    // moments were missed: go back to the start point, then collect.
    if (Number.isFinite(v.duration)) { v.currentTime = ${input.from}; await rooWait(v, 'seeked', 15000); }
    if (stopped()) return fail('stopped');
    rooPlayOnce(state);
    state.collecting = true;
    return { ok: true };
  })()`
}

export interface RecordStatus {
  running: boolean
  time: number
  ended: boolean
  paused: boolean
  /** Seconds of audio collected so far. */
  seconds: number
  readyState: number
}

export function recordingStatusExpression(): string {
  return `(() => {
    const state = window[${RECORDER_KEY}];
    if (!state) return { running: false, time: 0, ended: false, paused: true, seconds: 0, readyState: 0 };
    const v = state.v;
    return { running: true, time: state.endTime ?? v.currentTime, ended: v.ended || state.endTime !== undefined, paused: v.paused, seconds: state.samples / state.context.sampleRate, readyState: v.readyState };
  })()`
}

export interface RecordStopResult {
  samples: number
  /** [sample offset, element time when that buffer arrived], per buffer. */
  marks: [number, number][]
  /** Largest absolute sample, 0..1: 0 means only silence was captured. */
  peak: number
  restored: boolean
}

/**
 * Stops the recording, moves its PCM to the pull slot and puts the element
 * back as it was (time, mute, speed, loop, playing or paused).
 */
export function stopRecordingExpression(): string {
  return `(async () => {
    ${MEDIA_PRELUDE}
    const state = window[${RECORDER_KEY}];
    if (!state) return { samples: 0, marks: [], peak: 0, restored: false };
    delete window[${RECORDER_KEY}];
    const v = state.v;
    state.collecting = false;
    if (state.saved) v.pause();
    try { state.processor.disconnect(); state.source.disconnect(); } catch {}
    try { await state.context.close(); } catch {}
    const pcm = new Int16Array(state.samples);
    let offset = 0;
    for (const chunk of state.chunks) { pcm.set(chunk, offset); offset += chunk.length; }
    window[${PCM_KEY}] = pcm;
    v.removeEventListener('ended', state.onEnd);
    const restored = state.saved ? await rooPutBack(v, state.saved) : true;
    return { samples: state.samples, marks: state.marks, peak: state.peak, restored };
  })()`
}

/**
 * Runs before any page script in a hidden copy of a page (Page.
 * addScriptToEvaluateOnNewDocument): every media element is muted and stays
 * muted, so a copy that autoplays is never heard. captureStream() taps the
 * audio before the element's mute, so recording still gets the sound.
 */
export const MUTE_MEDIA_SCRIPT = `(() => {
  window.addEventListener('volumechange', (event) => { event.stopImmediatePropagation(); }, true);
  const proto = HTMLMediaElement.prototype;
  const muted = Object.getOwnPropertyDescriptor(proto, 'muted');
  if (!muted || !muted.set) return;
  Object.defineProperty(proto, 'muted', { configurable: true, enumerable: muted.enumerable, get() { return muted.get.call(this); }, set() { muted.set.call(this, true); } });
  const play = proto.play;
  proto.play = function () { muted.set.call(this, true); return play.apply(this, arguments); };
  document.addEventListener('play', (event) => { const el = event.target; if (el instanceof HTMLMediaElement) muted.set.call(el, true); }, true);
  document.addEventListener('loadstart', (event) => { const el = event.target; if (el instanceof HTMLMediaElement) muted.set.call(el, true); }, true);
})();`

export interface ClipStartResult {
  ok: boolean
  error?: string
  mimeType?: string
}

/**
 * Starts recording [from, to) of the element to WebM with MediaRecorder:
 * captureStream() gives its decoded picture and sound, the element plays at
 * normal speed (muted: the capture is taken before the mute) and the
 * recorder keeps the chunks on the page until they are pulled. As for a sound
 * recording, stopClipExpression() can end this script while it still waits.
 */
export function startClipExpression(input: {
  index: number
  from: number
  to: number
  audioOnly: boolean
  videoBitsPerSecond: number
}): string {
  return `(async () => {
    ${MEDIA_PRELUDE}
    const { el: v } = rooPick(${input.index});
    if (window[${CLIP_KEY}]) return { ok: false, error: 'a clip is already being recorded on this page' };
    if (v.mediaKeys) return { ok: false, error: 'the video is DRM-protected (Encrypted Media Extensions); browsers do not let pages record it' };
    if (!v.captureStream || typeof MediaRecorder === 'undefined') return { ok: false, error: 'this browser cannot record media elements' };
    const state = { v, chunks: [], to: ${input.to}, done: false, error: '' };
    window[${CLIP_KEY}] = state;
    const stopped = () => window[${CLIP_KEY}] !== state;
    const fail = async (error) => {
      if (!stopped()) {
        delete window[${CLIP_KEY}];
        await rooPutBack(v, state.saved);
      }
      return { ok: false, error };
    };
    if (v.readyState < 1) await rooWait(v, 'loadedmetadata', 10000);
    if (stopped()) return fail('stopped');
    state.saved = { currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0, paused: v.paused, muted: v.muted, playbackRate: v.playbackRate, loop: v.loop };
    let captures = window[${CAPTURE_KEY}];
    if (!captures) { captures = new WeakMap(); window[${CAPTURE_KEY}] = captures; }
    let stream = captures.get(v);
    if (!stream || stream.getTracks().some((t) => t.readyState === 'ended')) {
      try { stream = v.captureStream(); } catch (error) {
        delete window[${CLIP_KEY}];
        return { ok: false, error: 'the page does not allow recording this media (' + String((error && error.message) || error) + '); it is usually cross-origin' };
      }
      captures.set(v, stream);
    }
    v.pause();
    v.muted = true;
    v.playbackRate = 1;
    if (Number.isFinite(v.duration)) { v.currentTime = ${input.from}; await rooWait(v, 'seeked', 15000); }
    if (stopped()) return fail('stopped');
    let playing = false;
    try { playing = await rooPlay(v, ${PLAY_START_MS}); } catch (error) {
      return fail('the page refused to play the video: ' + String((error && error.message) || error));
    }
    if (!playing) return fail('the video did not start within ${PLAY_START_MS / 1000} s, no data is arriving');
    for (let i = 0; i < 100 && stream.getTracks().length === 0; i++) await new Promise((r) => setTimeout(r, 30));
    if (stopped()) return fail('stopped');
    const tracks = ${input.audioOnly} ? stream.getAudioTracks() : stream.getTracks();
    if (tracks.length === 0) return fail(${input.audioOnly} ? 'the video has no audio track' : 'the element gives no picture or sound to record');
    const hasVideo = tracks.some((t) => t.kind === 'video');
    const types = hasVideo ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'] : ['audio/webm;codecs=opus', 'audio/webm'];
    const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    // Restart from the start point now that the tracks exist, then record.
    v.pause();
    if (Number.isFinite(v.duration)) { v.currentTime = ${input.from}; await rooWait(v, 'seeked', 15000); }
    if (stopped()) return fail('stopped');
    const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType, videoBitsPerSecond: ${input.videoBitsPerSecond}, audioBitsPerSecond: 128000 });
    state.recorder = recorder;
    recorder.ondataavailable = (event) => { if (event.data && event.data.size) state.chunks.push(event.data); };
    recorder.onerror = (event) => { state.error = String((event.error && event.error.message) || 'recorder error'); };
    recorder.onstop = () => { state.done = true; };
    rooPlayOnce(state);
    recorder.start(1000);
    try { await rooPlay(v, ${PLAY_START_MS}); } catch {}
    return { ok: true, mimeType: recorder.mimeType || mimeType };
  })()`
}

export interface ClipStatus {
  running: boolean
  time: number
  ended: boolean
  paused: boolean
  bytes: number
  error?: string
}

export function clipStatusExpression(): string {
  return `(() => {
    const state = window[${CLIP_KEY}];
    if (!state) return { running: false, time: 0, ended: false, paused: true, bytes: 0 };
    const v = state.v;
    const bytes = state.chunks.reduce((sum, c) => sum + c.size, 0);
    return { running: true, time: state.endTime ?? v.currentTime, ended: v.ended || state.endTime !== undefined, paused: v.paused, bytes, error: state.error || undefined };
  })()`
}

export interface ClipStopResult {
  bytes: number
  mimeType: string
  restored: boolean
  error?: string
}

/** Stops the recorder, joins the chunks for pulling and puts the element back. */
export function stopClipExpression(): string {
  return `(async () => {
    ${MEDIA_PRELUDE}
    const state = window[${CLIP_KEY}];
    if (!state) return { bytes: 0, mimeType: '', restored: false };
    delete window[${CLIP_KEY}];
    const v = state.v;
    if (state.recorder && state.recorder.state !== 'inactive') {
      const stopped = new Promise((resolve) => { state.recorder.addEventListener('stop', resolve, { once: true }); setTimeout(resolve, 5000); });
      state.recorder.stop();
      await stopped;
    }
    if (state.saved) v.pause();
    const blob = new Blob(state.chunks, { type: (state.recorder && state.recorder.mimeType) || 'video/webm' });
    window[${CLIP_BYTES_KEY}] = new Uint8Array(await blob.arrayBuffer());
    v.removeEventListener('ended', state.onEnd);
    const restored = state.saved ? await rooPutBack(v, state.saved) : true;
    return { bytes: blob.size, mimeType: blob.type, restored, error: state.error || undefined };
  })()`
}

/** One slice of the recorded clip held on the page, as base64. */
export function pullClipExpression(start: number, count: number): string {
  return `(() => {
    const bytes = window[${CLIP_BYTES_KEY}];
    if (!bytes) return null;
    const slice = bytes.subarray(${start}, ${start + count});
    let binary = '';
    for (let i = 0; i < slice.length; i += 0x8000) binary += String.fromCharCode.apply(null, slice.subarray(i, i + 0x8000));
    return btoa(binary);
  })()`
}

export function releaseClipExpression(): string {
  return `(() => { delete window[${CLIP_BYTES_KEY}]; return true; })()`
}
