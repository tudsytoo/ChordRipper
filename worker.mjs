const provider = 'https://magic-chords.dev/api/v1';
const chordCatalogHost = 'https://songsearch.chords.wbou.dev';
const huggingfaceHost = 'https://datasets-server.huggingface.co';
const lrclibHost = 'https://lrclib.net';

const idPattern = /^[\w-]{11}$/;
const jobPattern = /^[\w-]{6,128}$/;
const songIdPattern = /^[\w-]{1,80}$/;

const json = (value, status = 200) => Response.json(value, {
  status,
  headers: { 'Cache-Control': 'no-store' }
});

async function catalog(path, params, host = chordCatalogHost, timeoutMs = 8000) {
  const url = new URL(path, host);
  url.search = new URLSearchParams(params);
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) return json({ error: 'The public chord catalog is unavailable.' }, 502);
  return json(await response.json());
}

function readableText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value?.simpleText === 'string') return value.simpleText.trim();
  return value?.runs?.map(run => run.text).join('').trim() || '';
}

function decodeEntities(text = '') {
  return text.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, entity => {
    const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
    if (named[entity]) return named[entity];
    const value = entity.startsWith('&#x')
      ? Number.parseInt(entity.slice(3, -1), 16)
      : Number(entity.slice(2, -1));
    return value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : entity;
  });
}

function searchTree(tree) {
  const videos = [];
  const seen = new Set();
  const visit = value => {
    if (!value || typeof value !== 'object' || videos.length >= 6) return;
    const video = value.videoRenderer;
    if (video && idPattern.test(video.videoId || '') && !seen.has(video.videoId)) {
      seen.add(video.videoId);
      const title = readableText(video.title);
      if (title) {
        videos.push({
          id: video.videoId,
          title,
          artist: readableText(video.ownerText || video.shortBylineText)
        });
      }
      return;
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(tree.contents ?? tree);
  return videos;
}

const unichordHost = 'https://unichord.co.il';
const unichordHeaders = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'he-IL,he;q=0.9,en;q=0.5'
};
const hebrewSearchCache = new Map();
const hebrewSongCache = new Map();
let unichordNonceCache;
let hebrewIndex;

function cacheSet(map, key, value, ttlMs, maxEntries = 100) {
  if (map.size >= maxEntries) map.delete(map.keys().next().value);
  map.set(key, { value, expires: Date.now() + ttlMs });
}

function cacheGet(map, key) {
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    map.delete(key);
    return null;
  }
  return hit.value;
}

function hebrewTokens(value) {
  return String(value || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}+/gu, '')
    .replace(/['״׳’"“”]/gu, '')
    .replace(/יי+/gu, 'י')
    .replace(/וו+/gu, 'ו')
    .match(/[\p{L}\p{N}]+/gu) || [];
}

function extractSlug(urlStr) {
  try {
    const parsed = new URL(urlStr, unichordHost);
    if (parsed.hostname !== 'unichord.co.il') return '';
    const match = /^\/shirim\/([^/?#]+)\/?$/.exec(parsed.pathname);
    return match ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
}

async function getUnichordNonce() {
  if (unichordNonceCache && unichordNonceCache.expires > Date.now()) return unichordNonceCache.value;
  const response = await fetch(unichordHost + '/', { headers: unichordHeaders, signal: AbortSignal.timeout(5000) });
  if (!response.ok) return '';
  const html = await response.text();
  const nonce = /"search_nonce":"([^"]+)"/.exec(html)?.[1] || '';
  if (nonce) unichordNonceCache = { value: nonce, expires: Date.now() + 6 * 3600_000 };
  return nonce;
}

function scoreHebrewMatch(terms, title, artist) {
  const titleWords = hebrewTokens(title);
  const artistWords = hebrewTokens(artist);
  const allWords = [...titleWords, ...artistWords];
  if (!terms.length || !allWords.length) return 0;
  const wordSet = new Set(allWords);
  const exactAll = terms.every(term => wordSet.has(term));
  const prefixAll = exactAll || terms.every(term =>
    wordSet.has(term) || (term.length >= 2 && allWords.some(word => word.startsWith(term)))
  );
  if (!prefixAll) return 0;
  let score = exactAll ? 100 : 60;
  const qStr = terms.join(' ');
  const tStr = titleWords.join(' ');
  const aStr = artistWords.join(' ');
  if (titleWords.some(w => terms.includes(w))) score += 40;
  if (artistWords.some(w => terms.includes(w))) score += 25;
  if (tStr === qStr || `${tStr} ${aStr}` === qStr || `${aStr} ${tStr}` === qStr) score += 80;
  else if (aStr === qStr) score += 50;
  return score;
}

async function queryUnichordAjax(query, nonce = '') {
  const body = new URLSearchParams({ action: 'achord_search_songs', query, page: '1' });
  if (nonce) body.set('nonce', nonce);
  const response = await fetch(unichordHost + '/wp-admin/admin-ajax.php', {
    method: 'POST',
    headers: { ...unichordHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) return null;
  const payload = await response.json().catch(() => null);
  if (!payload?.success || !Array.isArray(payload.data?.results)) return null;
  return payload.data.results;
}

async function hebrewCharts(query) {
  const terms = hebrewTokens(query);
  if (!terms.length) return json([]);
  const cacheKey = terms.join(' ');
  const cached = cacheGet(hebrewSearchCache, cacheKey);
  if (cached) return json(cached);

  let rawResults = null;
  try {
    rawResults = await queryUnichordAjax(query);
    if (!rawResults) {
      const nonce = await getUnichordNonce();
      if (nonce) rawResults = await queryUnichordAjax(query, nonce);
    }
  } catch {}

  const candidates = new Map();
  if (Array.isArray(rawResults)) {
    for (const entry of rawResults) {
      const slug = extractSlug(entry?.url || '');
      if (!slug) continue;
      const artist = decodeEntities(String(entry.singer || '')).trim();
      let title = decodeEntities(String(entry.display_title || entry.title || '')).trim();
      if (artist && title.includes('–')) {
        const parts = title.split(/\s+[–—-]\s+/u);
        if (parts.length >= 2 && hebrewTokens(parts.at(-1)).join(' ') === hebrewTokens(artist).join(' ')) {
          title = parts.slice(0, -1).join(' – ').trim();
        }
      }
      if (!title) continue;
      const url = `${unichordHost}/shirim/${encodeURIComponent(slug)}/`;
      candidates.set(slug, { title, artist, slug, url, source: 'unichord' });
    }
  } else {
    // Fallback to homepage index only if AJAX failed
    try {
      if (!hebrewIndex || hebrewIndex.expires <= Date.now()) {
        const response = await fetch(unichordHost + '/', { headers: unichordHeaders, signal: AbortSignal.timeout(5000) });
        if (response.ok) {
          const html = await response.text();
          const entries = new Map();
          for (const match of html.matchAll(/<a\b[^>]*\bhref=["']((?:https:\/\/unichord\.co\.il)?\/shirim\/[^"'?#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
            const slug = extractSlug(match[1]);
            const label = decodeEntities(match[2].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')).replace(/\s+/g, ' ').trim();
            const parts = label.split(/\s+[–—-]\s+/u);
            if (!slug || parts.length !== 2 || !parts.every(part => /\p{Script=Hebrew}/u.test(part))) continue;
            entries.set(slug, { title: parts[0], artist: parts[1], slug, url: `${unichordHost}/shirim/${encodeURIComponent(slug)}/`, source: 'unichord' });
          }
          if (entries.size) hebrewIndex = { songs: [...entries.values()], expires: Date.now() + 15 * 60_000 };
        }
      }
      for (const song of hebrewIndex?.songs || []) candidates.set(song.slug, song);
    } catch {}
  }

  const ranked = [...candidates.values()]
    .map(song => ({ song, score: scoreHebrewMatch(terms, song.title, song.artist) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map(item => item.song);

  cacheSet(hebrewSearchCache, cacheKey, ranked, 10 * 60_000);
  return json(ranked);
}

async function hebrewSong(rawSlug) {
  const slug = String(rawSlug || '').trim();
  if (!slug || slug.length > 200 || /[\\/?#]|\.\./.test(slug)) {
    return json({ error: 'Invalid Hebrew song slug.' }, 400);
  }
  const cached = cacheGet(hebrewSongCache, slug);
  if (cached) return json(cached);

  const url = `${unichordHost}/shirim/${encodeURIComponent(slug)}/`;
  const response = await fetch(url, { headers: unichordHeaders, signal: AbortSignal.timeout(7000) });
  if (!response.ok) return json({ error: 'Hebrew chord sheet could not be loaded.' }, 502);
  const html = await response.text();
  const rawAttr = /data-song-raw="([^"]*)"/.exec(html)?.[1];
  if (!rawAttr) return json({ error: 'Chord sheet content was not found.' }, 404);

  const raw = decodeEntities(rawAttr).replace(/\r\n?/g, '\n').trim();
  const title = decodeEntities(/<h1[^>]*class="[^"]*achord-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]?.replace(/<[^>]+>/g, '') || '').trim();
  const artist = decodeEntities(/<h2[^>]*class="[^"]*achord-performer[^"]*"[^>]*>([\s\S]*?)<\/h2>/i.exec(html)?.[1]?.replace(/<[^>]+>/g, '') || '').trim();
  const capoNum = Number.parseInt(/data-base-capo="(\d+)"/.exec(html)?.[1] || '0', 10);
  const capo = Number.isInteger(capoNum) && capoNum >= 0 && capoNum <= 7 ? capoNum : 0;
  const ytCandidate = /(?:youtube\.com\/embed\/|youtu\.be\/|data-youtube-id=["'])([\w-]{11})/.exec(html)?.[1] || '';
  const videoId = idPattern.test(ytCandidate) ? ytCandidate : undefined;

  const song = { title, artist, raw, capo, videoId, url, source: 'unichord' };
  cacheSet(hebrewSongCache, slug, song, 30 * 60_000);
  return json(song);
}

const ugSearchCache = new Map();
const ugTabCache = new Map();
const ugIdPattern = /^\d{1,12}$/;
const ugPathPattern = /^(?:[a-z0-9_-]+\/)?[a-z0-9_-]{1,180}$/i;

function extractUgPath(tabUrl, fallbackId) {
  try {
    const parsed = new URL(tabUrl);
    if (parsed.hostname === 'tabs.ultimate-guitar.com' && parsed.pathname.startsWith('/tab/')) {
      const rel = parsed.pathname.slice(5).replace(/^\/+|\/+$/g, '');
      if (ugPathPattern.test(rel)) return rel;
    }
  } catch {}
  return ugIdPattern.test(fallbackId) ? fallbackId : '';
}

function extractUgStore(html) {
  const match = /class="js-store"[^>]*data-content="([^"]+)"/.exec(html);
  if (!match) return null;
  try {
    return JSON.parse(decodeEntities(match[1]));
  } catch {
    return null;
  }
}

async function ugSearch(query) {
  const terms = hebrewTokens(query);
  if (!terms.length) return json([]);
  const cacheKey = terms.join(' ');
  const cached = cacheGet(ugSearchCache, cacheKey);
  if (cached) return json(cached);

  const url = 'https://www.ultimate-guitar.com/search.php?' + new URLSearchParams({
    search_type: 'title',
    value: query
  });
  const response = await fetch(url, { headers: unichordHeaders, signal: AbortSignal.timeout(7000) });
  if (!response.ok) return json([]);
  const store = extractUgStore(await response.text());
  const rawResults = store?.store?.page?.data?.results;
  if (!Array.isArray(rawResults)) return json([]);

  // Deduplicate by (song_name, artist_name), keeping the highest-rated/most-voted Chords version
  const bestBySong = new Map();
  for (const entry of rawResults) {
    if (entry?.type !== 'Chords') continue;
    const id = String(entry.id ?? '');
    if (!ugIdPattern.test(id)) continue;
    const tabPath = extractUgPath(entry.tab_url || '', id);
    if (!tabPath) continue;
    const title = String(entry.song_name || '').trim();
    const artist = String(entry.artist_name || '').trim();
    if (!title) continue;
    const relevance = scoreHebrewMatch(terms, title, artist);
    if (relevance <= 0) continue;
    const rating = Number(entry.rating) || 0;
    const votes = Number(entry.votes) || 0;
    const quality = rating * Math.log10(votes + 2);
    const dedupeKey = `${hebrewTokens(title).join(' ')}|${hebrewTokens(artist).join(' ')}`;
    const prev = bestBySong.get(dedupeKey);
    if (!prev || quality > prev.quality) {
      bestBySong.set(dedupeKey, {
        id,
        tabPath,
        title,
        artist,
        rating: rating ? Number(rating.toFixed(1)) : undefined,
        votes: votes || undefined,
        url: `https://tabs.ultimate-guitar.com/tab/${tabPath}`,
        source: 'ug',
        relevance,
        quality
      });
    }
  }

  const ranked = [...bestBySong.values()]
    .sort((a, b) => (b.relevance + Math.min(40, b.quality * 3)) - (a.relevance + Math.min(40, a.quality * 3)))
    .slice(0, 12)
    .map(({ relevance, quality, ...item }) => item);

  cacheSet(ugSearchCache, cacheKey, ranked, 10 * 60_000);
  return json(ranked);
}

async function ugTab(rawRef) {
  const ref = String(rawRef || '').trim().replace(/^\/+|\/+$/g, '');
  if (!ugPathPattern.test(ref) || ref.includes('..')) return json({ error: 'Invalid tab ID.' }, 400);
  const cached = cacheGet(ugTabCache, ref);
  if (cached) return json(cached);

  const url = `https://tabs.ultimate-guitar.com/tab/${ref}`;
  const response = await fetch(url, { headers: unichordHeaders, signal: AbortSignal.timeout(7000) });
  if (!response.ok) return json({ error: 'Chord sheet could not be loaded.' }, 502);
  const store = extractUgStore(await response.text());
  const data = store?.store?.page?.data;
  const content = data?.tab_view?.wiki_tab?.content;
  if (typeof content !== 'string' || !content.trim()) {
    return json({ error: 'Chord sheet content was not found.' }, 404);
  }
  const capoNum = Number.parseInt(String(data?.tab_view?.meta?.capo ?? '0'), 10);
  const capo = Number.isInteger(capoNum) && capoNum >= 0 && capoNum <= 7 ? capoNum : 0;
  const tab = {
    id: String(data?.tab?.id || ref),
    title: String(data?.tab?.song_name || '').trim(),
    artist: String(data?.tab?.artist_name || '').trim(),
    key: String(data?.tab?.tonality_name || data?.tab_view?.meta?.tonality || '').trim() || undefined,
    capo,
    content: content.replace(/\r\n?/g, '\n'),
    url: typeof data?.tab?.tab_url === 'string' ? data.tab.tab_url : url,
    source: 'ug'
  };
  cacheSet(ugTabCache, ref, tab, 30 * 60_000);
  return json(tab);
}



async function videoSearch(query, env, language) {
  if (env.YOUTUBE_API_KEY) {
    const params = new URLSearchParams({ part: 'snippet', type: 'video', maxResults: '6', q: query, key: env.YOUTUBE_API_KEY });
    params.set('relevanceLanguage', language);
    if (language === 'he') params.set('regionCode', 'IL');
    const response = await fetch('https://www.googleapis.com/youtube/v3/search?' + params, { signal: AbortSignal.timeout(9000) });
    if (!response.ok) return json({ error: 'YouTube search is unavailable.' }, 502);
    const data = await response.json();
    return json({
      videos: (data.items ?? [])
        .filter(entry => idPattern.test(entry.id?.videoId || ''))
        .map(entry => ({
          id: entry.id.videoId,
          title: decodeEntities(entry.snippet?.title),
          artist: decodeEntities(entry.snippet?.channelTitle)
        }))
    });
  }
  const url = new URL('https://www.youtube.com/results');
  url.searchParams.set('search_query', query);
  url.searchParams.set('hl', language);
  if (language === 'he') url.searchParams.set('gl', 'IL');
  const response = await fetch(url, {
    headers: {
      'Accept-Language': language === 'he' ? 'he-IL,he;q=0.9,en;q=0.5' : 'en-US,en;q=0.8',
      Accept: 'text/html'
    },
    signal: AbortSignal.timeout(9000)
  });
  if (!response.ok) return json({ error: 'YouTube search is unavailable.' }, 502);
  const body = await response.text();
  const match = /(?:var ytInitialData\s*=|window\["ytInitialData"\]\s*=)\s*(\{[\s\S]*?\});\s*<\/script>/.exec(body);
  if (!match) return json({ error: 'YouTube search is unavailable.' }, 502);
  return json({ videos: searchTree(JSON.parse(match[1])) });
}

async function metadata(id) {
  try {
    const url = new URL('https://www.youtube.com/oembed');
    url.search = new URLSearchParams({ url: 'https://www.youtube.com/watch?v=' + id, format: 'json' });
    const response = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (response.ok) {
      const data = await response.json();
      return { title: data.title, artist: data.author_name };
    }
  } catch {}
  return {};
}

function parseTime(value) {
  if (value === null || value === undefined || value === '') return NaN;
  if (typeof value === 'string' && value.includes(':')) {
    return value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  }
  return Number(value);
}

function started(entry) {
  return parseTime(
    entry.start ?? entry.start_time ?? entry.startTime ?? entry.start_sec ??
    entry.start_s ?? entry.time ?? entry.t ?? entry.timestamp ?? entry.onset ?? entry[0]
  );
}

function ended(entry) {
  return parseTime(entry.end ?? entry.end_time ?? entry.endTime ?? entry.end_sec ?? entry.end_s ?? entry[1]);
}

function normalizeLyrics(objects) {
  const lists = objects.flatMap(value =>
    [value.lyrics, value.transcription, value.transcript, value.lyric_segments, value.lyricSegments, value.lines, value.segments, value.words]
      .flatMap(child => Array.isArray(child) ? [child] : [child?.lines, child?.segments, child?.words])
  );
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    const rows = list.flatMap(entry => {
      if (!entry || typeof entry !== 'object') return [];
      const start = started(entry);
      const end = ended(entry);
      const words = (Array.isArray(entry.words) ? entry.words : []).flatMap(word => {
        const text = word?.text ?? word?.word;
        const ws = word ? started(word) : NaN;
        return typeof text === 'string' && text.trim() && Number.isFinite(ws) ? [{ text: text.trim(), start: ws }] : [];
      });
      const raw = entry.text ?? entry.lyric ?? entry.line ?? entry.word ?? entry[2] ?? words.map(word => word.text).join(' ');
      if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(start) || start < 0) return [];
      return [{ text: raw.trim().slice(0, 500), start, end: Number.isFinite(end) && end > start ? end : start + 2, words }];
    }).sort((a, b) => a.start - b.start).slice(0, 600);
    if (rows.length > 8 && rows.filter(row => !row.text.includes(' ') && !row.words.length).length / rows.length > 0.8) {
      const lines = [];
      for (const row of rows) {
        const last = lines.at(-1);
        if (!last || row.start - last.end > 0.65 || last.words.length >= 9 || /[.!?]$/u.test(last.text)) {
          lines.push({ ...row, words: [{ text: row.text, start: row.start }] });
        } else {
          last.text += ' ' + row.text;
          last.end = row.end;
          last.words.push({ text: row.text, start: row.start });
        }
      }
      return lines;
    }
    if (rows.length) return rows;
  }
  return [];
}

function normalizeResults(value) {
  const objects = [
    value, value?.result, value?.data, value?.analysis, value?.result?.analysis,
    value?.data?.result, value?.chord_analysis, value?.result?.chord_analysis, value?.result?.data
  ].filter(Boolean);
  const keyOf = key => typeof key === 'string'
    ? key
    : key?.name || key?.label || (key?.tonic ? [key.tonic, key.mode].filter(Boolean).join(' ') : undefined);
  const events = [];
  const lists = objects.flatMap(record =>
    Array.isArray(record)
      ? [record]
      : [record.chords, record.chord_segments, record.chordSegments, record.chord_events, record.chordEvents, record.segments, record.progression, record.chord_progression, record.chordTrack, record.chord_track]
          .flatMap(series => Array.isArray(series) ? [series] : [series?.events, series?.chords, series?.segments])
  );
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const chord = String(entry.chord?.label ?? entry.chord?.name ?? entry.chord ?? entry.label ?? entry.name ?? entry.symbol ?? entry[2] ?? '')
        .trim().replaceAll('♯', '#').replaceAll('♭', 'b');
      const start = started(entry);
      if (/^[A-G][#b]?(?:[\w:+()#/\-ø°Δ♭♯]{0,24})$/u.test(chord) && Number.isFinite(start) && start >= 0) {
        events.push({ chord, start });
      }
    }
    if (events.length) break;
  }
  const info = objects.flatMap(record => [record, record.metadata, record.meta, record.summary]).filter(Boolean);
  const first = read => info.map(read).find(val => val !== undefined && val !== null && val !== '');
  const bpm = Number(first(record => record.bpm ?? record.tempo?.bpm ?? record.tempo));
  return {
    chords: events.sort((a, b) => a.start - b.start).filter((entry, i, sorted) => i === 0 || entry.chord !== sorted[i - 1].chord).slice(0, 1000),
    lyrics: normalizeLyrics(objects),
    bpm: bpm > 0 && Number.isFinite(bpm) ? bpm : undefined,
    key: keyOf(first(record => record.key ?? record.musical_key ?? record.detected_key)),
    title: first(record => record.title ?? record.song_title ?? record.track_title),
    artist: first(record => record.artist ?? record.channel)
  };
}

async function upstream(path, init) {
  return fetch(provider + path, { ...init, signal: AbortSignal.timeout(24000) });
}

function upstreamError(response) {
  if (response.status === 429) return json({ error: 'The chord service is at its request limit. Try again later or analyze an audio file.' }, 429);
  if ([404, 410].includes(response.status)) return json({ error: 'This chord analysis expired or could not be found. Submit the link again.' }, 404);
  if ([400, 422].includes(response.status)) return json({ error: 'The chord service could not open this YouTube video. Try a different recording or an audio file.' }, 422);
  return json({ error: 'The YouTube chord service is temporarily unavailable. You can still analyze an audio file.' }, 502);
}

async function analyze(request) {
  if (Number(request.headers.get('content-length')) > 1024) return json({ error: 'Submit one YouTube video link.' }, 413);
  const data = await request.json().catch(() => null);
  if (!idPattern.test(data?.id ?? '')) return json({ error: 'Enter a valid YouTube video link.' }, 400);
  const kind = data.kind === 'lyrics' ? 'lyrics' : 'chords';
  const response = await upstream(kind === 'lyrics' ? '/transcribe/url' : '/analyze/url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=' + data.id })
  });
  if (!response.ok) return upstreamError(response);
  const result = await response.json();
  const chart = normalizeResults(result);
  if (chart[kind].length) return json(chart);
  const jobId = result.job_id ?? result.jobId ?? result.id;
  if (!jobPattern.test(jobId ?? '')) return json({ error: 'The chord service did not return an analysis job.' }, 502);
  return json({ jobId, videoId: data.id }, 202);
}

async function poll(jobId, videoId) {
  const path = '/jobs/' + jobId;
  const response = await upstream(path);
  if (!response.ok) return upstreamError(response);
  const job = await response.json();
  const status = String(job.status ?? job.state ?? job.job?.status ?? '').toLowerCase();
  if (['failed', 'error', 'canceled', 'cancelled', 'expired'].includes(status)) {
    return json({ error: 'The service could not analyze this video. Try another recording or analyze an audio file.' }, 422);
  }
  if (!['complete', 'completed', 'done', 'success', 'succeeded', 'finished', 'ready'].includes(status) && !job.result) {
    const pct = Number(job.progress_percentage);
    return json({
      jobId,
      ...(Number.isFinite(pct) && pct >= 0 ? { progress: Math.min(99, Math.round(pct)) } : {}),
      ...(typeof job.message === 'string' && job.message.trim() ? { message: job.message.trim().slice(0, 120) } : {})
    }, 202);
  }
  const result = await upstream(path + '/result');
  if (result.status === 409) return json({ jobId, progress: 99 }, 202);
  if (!result.ok) return upstreamError(result);
  const chart = normalizeResults(await result.json());
  const source = (!chart.title && idPattern.test(videoId ?? '')) ? await metadata(videoId) : {};
  return json({ ...chart, ...source });
}

function isSafeAlignedFilter(where) {
  if (!where || where.length > 1500) return false;
  const clause = '"(?:song_name|artist_name)"=\'(?:[^\']|\'\'){1,120}\'';
  const group = `(?:${clause}(?: OR ${clause}){0,11})`;
  const pattern = new RegExp(`^(?:${group}|\\(${group}\\) AND \\(${group}\\))$`);
  return pattern.test(where);
}

function clampLength(raw, fallback, max) {
  const n = Number.parseInt(raw || '', 10);
  if (!Number.isFinite(n) || n <= 0) return String(fallback);
  return String(Math.min(n, max));
}

async function serveAppHtml(request, env) {
  if (!env.ASSETS) return new Response('App asset binding is not configured.', { status: 500 });
  const assetUrl = new URL('/ChordRipper.html', request.url);
  const assetResp = await env.ASSETS.fetch(new Request(assetUrl, { method: 'GET' }));
  if (!assetResp.ok) return new Response('ChordRipper.html not found.', { status: 404 });
  return new Response(assetResp.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    }
  });
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/ChordRipper.html') {
          return await serveAppHtml(request, env);
        }

        if (url.pathname === '/api/lyrics') {
          const q = url.searchParams.get('q')?.trim();
          const title = url.searchParams.get('track_name')?.trim();
          const artist = url.searchParams.get('artist_name')?.trim();
          if (q) {
            if (q.length > 300) return json({ error: 'Query is too long.' }, 400);
            return await catalog('/api/search', { q }, lrclibHost, 8000);
          }
          if (!title || title.length > 300 || (artist && artist.length > 300)) {
            return json({ error: 'Enter a song title.' }, 400);
          }
          return await catalog('/api/search', { track_name: title, ...(artist ? { artist_name: artist } : {}) }, lrclibHost, 8000);
        }

        if (url.pathname === '/api/search') {
          const query = url.searchParams.get('q')?.trim();
          const language = url.searchParams.get('lang') === 'he' ? 'he' : 'en';
          return query && query.length <= 300
            ? await videoSearch(query, env, language)
            : json({ error: 'Enter a song title and artist.' }, 400);
        }

        if (url.pathname === '/catalog/hebrew') {
          const query = url.searchParams.get('q')?.trim();
          return query?.length <= 300 && /\p{Script=Hebrew}/u.test(query)
            ? await hebrewCharts(query)
            : json([]);
        }

        if (url.pathname === '/catalog/hebrew/song') {
          const slug = url.searchParams.get('slug')?.trim();
          return slug ? await hebrewSong(slug) : json({ error: 'Missing Hebrew song slug.' }, 400);
        }

        if (url.pathname === '/catalog/ug/search') {
          const query = url.searchParams.get('q')?.trim();
          return query && query.length <= 300 ? await ugSearch(query) : json([]);
        }

        if (url.pathname === '/catalog/ug/tab') {
          const id = url.searchParams.get('id')?.trim();
          return id ? await ugTab(id) : json({ error: 'Missing tab ID.' }, 400);
        }

        if (url.pathname === '/catalog/api/search') {
          const query = url.searchParams.get('q')?.trim();
          return query && query.length <= 300
            ? await catalog('/api/search', { q: query, limit: '8' })
            : json({ error: 'Enter a song title.' }, 400);
        }

        const songMatch = url.pathname.match(/^\/catalog\/api\/songs\/([\w-]{1,80})$/);
        if (songMatch && songIdPattern.test(songMatch[1])) {
          return await catalog('/api/songs/' + songMatch[1], {});
        }

        if (url.pathname === '/catalog/datasets/search') {
          const query = url.searchParams.get('query')?.trim();
          if (!query || query.length > 300) return json({ error: 'Enter a song title.' }, 400);
          const length = clampLength(url.searchParams.get('length'), 24, 100);
          return await catalog(
            '/search',
            { dataset: 'GildasLeDrogoff/spotify-huge-track-analysis-dataset', config: 'default', split: 'train', query, length },
            huggingfaceHost,
            14000
          );
        }

        if (url.pathname === '/catalog/datasets/filter') {
          const dataset = url.searchParams.get('dataset') || 'ailsntua/Chordonomicon';
          const where = url.searchParams.get('where') || '';
          if (dataset === 'jammai/chords_and_lyrics') {
            if (!isSafeAlignedFilter(where)) return json({ error: 'Invalid filter query.' }, 400);
            const length = clampLength(url.searchParams.get('length'), 40, 50);
            return await catalog(
              '/filter',
              { dataset: 'jammai/chords_and_lyrics', config: 'default', split: 'train', where, length },
              huggingfaceHost,
              12000
            );
          }
          if (dataset === 'ailsntua/Chordonomicon') {
            if (!/^"spotify_song_id"='[\da-zA-Z]{22}'(?: OR "spotify_song_id"='[\da-zA-Z]{22}'){0,19}$/.test(where)) {
              return json({ error: 'Invalid track IDs.' }, 400);
            }
            const length = clampLength(url.searchParams.get('length'), 40, 50);
            return await catalog(
              '/filter',
              { dataset: 'ailsntua/Chordonomicon', config: 'default', split: 'train', where, length },
              huggingfaceHost,
              16000
            );
          }
          return json({ error: 'Unsupported dataset.' }, 400);
        }

        const job = /^\/api\/job\/([\w-]{6,128})$/.exec(url.pathname);
        if (job) return await poll(job[1], url.searchParams.get('v'));
      }

      if (request.method === 'POST' && url.pathname === '/api/analyze') {
        return await analyze(request);
      }

      return new Response('Page not found', { status: 404 });
    } catch {
      return json({ error: 'The online service is temporarily unavailable. You can still open a practice chart or analyze an audio file.' }, 502);
    }
  }
};
