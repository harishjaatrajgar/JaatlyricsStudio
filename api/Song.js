// /api/songs.js  -  Vercel Serverless Function (Node 18+)
// YouTube Data API v3 se Haryanvi / Punjabi gaane search karta hai.
// API key sirf server par rehti hai: process.env.YOUTUBE_API_KEY

const ENDPOINT = 'https://www.googleapis.com/youtube/v3/search';
const TTL = 6 * 60 * 60 * 1000;          // 6 ghante ka memory cache
const CACHE = new Map();                  // key -> { at, data }
const LANGS = {
  haryanvi: { base: 'haryanvi songs', rel: 'hi' },
  punjabi:  { base: 'punjabi songs',  rel: 'pa' }
};

const decode = (s) => String(s || '')
  .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const artistOf = (ch) => decode(ch).replace(/\s*-\s*Topic$/i, '').trim();

async function searchOne(key, lang, q, token) {
  const cfg = LANGS[lang];
  const params = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',          // Music
    videoEmbeddable: 'true',        // sirf wahi video jo embed ho sakte hain
    videoSyndicated: 'true',        // bahar ki sites par chalne wale
    maxResults: '20',
    regionCode: 'IN',
    relevanceLanguage: cfg.rel,
    safeSearch: 'moderate',
    q: q ? `${q} ${cfg.base}` : cfg.base,
    fields: 'nextPageToken,items(id/videoId,snippet(title,channelTitle,thumbnails/medium/url))',
    key
  });
  if (token) params.set('pageToken', token);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`${ENDPOINT}?${params}`, { signal: ctl.signal });
    const j = await r.json();
    if (!r.ok) {
      const msg = (j.error && j.error.message) || `YouTube API error ${r.status}`;
      const err = new Error(msg);
      err.quota = !!(j.error && j.error.errors && j.error.errors.some(e => e.reason === 'quotaExceeded'));
      throw err;
    }
    const items = (j.items || [])
      .filter(it => it.id && it.id.videoId)
      .map(it => ({
        id: it.id.videoId,
        title: decode(it.snippet.title),
        artist: artistOf(it.snippet.channelTitle),
        lang,
        thumbnail: (it.snippet.thumbnails && it.snippet.thumbnails.medium && it.snippet.thumbnails.medium.url) || ''
      }));
    return { items, next: j.nextPageToken || '' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async (req, res) => {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return res.status(500).json({ error: 'YOUTUBE_API_KEY set nahi hai (Vercel Environment Variables me daaliye)' });

  const lang = ['haryanvi', 'punjabi', 'all'].includes(req.query.lang) ? req.query.lang : 'all';
  const q = String(req.query.q || '').trim().slice(0, 80);
  const pageToken = String(req.query.pageToken || '').slice(0, 200);
  const langs = lang === 'all' ? ['haryanvi', 'punjabi'] : [lang];
  const cacheKey = `${lang}|${q.toLowerCase()}|${pageToken}`;

  const hit = CACHE.get(cacheKey);
  if (hit && Date.now() - hit.at < TTL) {
    res.setHeader('Cache-Control', 'public, s-maxage=21600, stale-while-revalidate=86400');
    return res.status(200).json({ ...hit.data, cached: true });
  }

  // 'all' mode me token = "<haryanviToken>~<punjabiToken>", 'END' = us bhasha ke page khatam
  const parts = pageToken ? pageToken.split('~') : [];
  try {
    const results = await Promise.all(langs.map(async (l, i) => {
      const t = parts[i] || '';
      if (t === 'END') return { items: [], next: 'END' };
      return searchOne(key, l, q, t);
    }));

    // interleave + duplicate-free
    const seen = new Set();
    const items = [];
    const longest = Math.max(...results.map(r => r.items.length));
    for (let i = 0; i < longest; i++) {
      for (const r of results) {
        const s = r.items[i];
        if (s && !seen.has(s.id)) { seen.add(s.id); items.push(s); }
      }
    }
    const nexts = results.map(r => r.next || 'END');
    const nextPageToken = nexts.every(n => n === 'END') ? '' : nexts.join('~');

    const data = { items, nextPageToken };
    CACHE.set(cacheKey, { at: Date.now(), data });
    if (CACHE.size > 300) CACHE.delete(CACHE.keys().next().value);

    res.setHeader('Cache-Control', 'public, s-maxage=21600, stale-while-revalidate=86400');
    return res.status(200).json(data);
  } catch (e) {
    if (hit) return res.status(200).json({ ...hit.data, cached: true, stale: true }); // purana cache de do
    return res.status(e.quota ? 429 : 502).json({
      error: e.quota ? 'Aaj ka YouTube API quota khatam ho gaya. Kal try kijiye.' : e.message
    });
  }
};
