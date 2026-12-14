// Voice-friendly endpoints for Apple Shortcuts ("Hey Siri, add X to my watchlist").
//
// Auth model: every request must present the shared secret from the
// SIRI_SHARED_SECRET env var, either as the X-Siri-Token header or a ?token=
// query param. The TMDB session never leaves the server: TMDB_SESSION_ID (and
// optionally TMDB_ACCOUNT_ID, resolved lazily via /account) are env vars.
//
// Actions:
//   GET/POST ?action=resolve&title=The Bear[&limit=5]
//     -> { ok, match: "exact"|"fuzzy", candidates: [{ media_type, media_id, title, year }] }
//   POST ?action=watchlist { media_type, media_id, watchlist?, title?, year? }
//     -> { ok, message }   (title/year are only echoed into the spoken message)
//   POST ?action=rate { media_type, media_id, rating, title?, year? }
//     -> { ok, message }   (rating: 0.5-10 in 0.5 steps, TMDB scale)
//   GET ?action=whoami
//     -> { ok, username, account_id }   (setup sanity check)

import { handler as astraHandler } from './astra.js';

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';

const SIRI_TOKEN = (process.env.SIRI_SHARED_SECRET || '').trim();
const TMDB_SESSION_ID = (process.env.TMDB_SESSION_ID || '').trim();
const TMDB_READ_TOKEN = (process.env.TMDB_READ_TOKEN || '').trim();
let cachedAccountId = (process.env.TMDB_ACCOUNT_ID || '').trim();

function json(statusCode, obj) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  };
}

function providedToken(event) {
  const headers = event.headers || {};
  const qs = event.queryStringParameters || {};
  return String(headers['x-siri-token'] || headers['X-Siri-Token'] || qs.token || '').trim();
}

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function tmdbFetch(path, options = {}) {
  const url = `${TMDB_BASE_URL}${path}${path.includes('?') ? '&' : '?'}session_id=${encodeURIComponent(TMDB_SESSION_ID)}`;
  const resp = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${TMDB_READ_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.success === false) {
    const message = data.status_message || `TMDB returned ${resp.status}`;
    const err = new Error(message);
    err.statusCode = resp.status;
    throw err;
  }
  return data;
}

async function getAccountId() {
  if (cachedAccountId) return cachedAccountId;
  const account = await tmdbFetch('/account');
  cachedAccountId = String(account.id);
  return cachedAccountId;
}

async function resolveTitle(qs) {
  const title = String(qs.title || '').trim();
  const limit = Math.max(1, Math.min(10, parseInt(qs.limit, 10) || 5));
  if (title.length < 2) return json(400, { ok: false, error: 'Missing or too-short title' });

  const resp = await astraHandler({
    queryStringParameters: {
      action: 'search',
      query: title,
      content_types: 'movies,tvshows',
      // Fetch a full pool regardless of `limit`: exact-title versions (the 1995
      // vs 2026 "Pride and Prejudice") may sit anywhere in the result set, and
      // we re-rank by popularity before slicing down.
      page_size: '20',
    },
  });
  const payload = JSON.parse(resp.body || '{}');
  const results = Array.isArray(payload.results) ? payload.results : [];

  const candidates = results
    .filter((r) => (r.content_type === 'movie' || r.content_type === 'tv') && r.id != null)
    .map((r) => ({
      media_type: r.content_type,
      media_id: String(r.id),
      title: r.title || r.name,
      year: String(r.release_date || r.first_air_date || '').slice(0, 4) || undefined,
      // Ready-made for a Shortcuts "Choose from List" step.
      label: `${r.title || r.name}${String(r.release_date || r.first_air_date || '').slice(0, 4) ? ` (${String(r.release_date || r.first_air_date || '').slice(0, 4)})` : ''} — ${r.content_type === 'tv' ? 'TV' : 'Movie'}`,
      _popularity: Number(r.popularity) || 0,
    }));

  // Exact-title hits rank first, most popular version ahead (the 1995 "Pride
  // and Prejudice" should beat the 1952 one): voice flows should rarely need
  // disambiguation, and Choose-from-List shows years when they do.
  const wanted = normalizeTitle(title);
  const exacts = candidates.filter((c) => normalizeTitle(c.title) === wanted);
  const byPopularity = (a, b) => b._popularity - a._popularity;
  exacts.sort(byPopularity);
  const rest = candidates.filter((c) => !exacts.includes(c)).sort(byPopularity);
  const ranked = [...exacts, ...rest].slice(0, limit)
    .map(({ _popularity, ...c }) => c);

  return json(200, {
    ok: true,
    match: exacts.length > 0 ? 'exact' : 'fuzzy',
    candidates: ranked,
  });
}

function readWriteParams(event) {
  let body = {};
  if (event.body) {
    try { body = JSON.parse(event.body); } catch { return { error: 'Body must be JSON' }; }
  }
  const mediaType = String(body.media_type || '').toLowerCase();
  if (mediaType !== 'movie' && mediaType !== 'tv') {
    return { error: "media_type must be 'movie' or 'tv'" };
  }
  const mediaId = Number(body.media_id);
  if (!Number.isInteger(mediaId) || mediaId <= 0) {
    return { error: 'media_id must be a positive integer (from the resolve step)' };
  }
  const label = body.title ? `${body.title}${body.year ? ` (${body.year})` : ''}` : null;
  return { mediaType, mediaId, label };
}

async function addToWatchlist(event) {
  const params = readWriteParams(event);
  if (params.error) return json(400, { ok: false, error: params.error });
  const { mediaType, mediaId, label } = params;
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { /* already validated */ }
  const watchlist = body.watchlist !== false;

  const accountId = await getAccountId();
  await tmdbFetch(`/account/${accountId}/watchlist`, {
    method: 'POST',
    body: { media_type: mediaType, media_id: mediaId, watchlist },
  });

  const verb = watchlist ? 'Added' : 'Removed';
  return json(200, {
    ok: true,
    message: label
      ? `${verb} ${label} ${watchlist ? 'to' : 'from'} your watchlist.`
      : watchlist ? 'Added to your watchlist.' : 'Removed from your watchlist.',
  });
}

async function rateTitle(event) {
  const params = readWriteParams(event);
  if (params.error) return json(400, { ok: false, error: params.error });
  const { mediaType, mediaId, label } = params;
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { /* already validated */ }
  const rating = Number(body.rating);
  if (!Number.isFinite(rating) || rating < 0.5 || rating > 10 || (rating * 2) % 1 !== 0) {
    return json(400, { ok: false, error: 'rating must be between 0.5 and 10 in 0.5 steps' });
  }

  await tmdbFetch(`/${mediaType}/${mediaId}/rating`, {
    method: 'POST',
    body: { value: rating },
  });

  return json(200, {
    ok: true,
    message: label ? `Rated ${label} ${rating} out of 10.` : `Rated it ${rating} out of 10.`,
  });
}

export async function handler(event) {
  const qs = event.queryStringParameters || {};
  const action = String(qs.action || '');

  if (!SIRI_TOKEN) {
    return json(500, { ok: false, error: 'SIRI_SHARED_SECRET is not configured on the server' });
  }
  if (providedToken(event) !== SIRI_TOKEN) {
    return json(401, { ok: false, error: 'Unauthorized' });
  }

  try {
    if (action === 'resolve') {
      return await resolveTitle(qs);
    }
    // Write actions need the TMDB session.
    if (!TMDB_SESSION_ID || !TMDB_READ_TOKEN) {
      return json(500, { ok: false, error: 'TMDB_SESSION_ID/TMDB_READ_TOKEN not configured on the server' });
    }
    if (action === 'watchlist') {
      return await addToWatchlist(event);
    }
    if (action === 'rate') {
      return await rateTitle(event);
    }
    if (action === 'whoami') {
      const account = await tmdbFetch('/account');
      return json(200, { ok: true, username: account.username, account_id: account.id });
    }
    return json(400, { ok: false, error: "action must be one of: resolve, watchlist, rate, whoami" });
  } catch (e) {
    console.error(`[siri] ${action} failed:`, e);
    return json(e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 502, {
      ok: false,
      error: e.message || 'Upstream failure',
    });
  }
}
