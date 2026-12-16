// Voice-friendly endpoints for Apple Shortcuts ("Hey Siri, add X to my watchlist").
//
// Multi-user auth: each user links from the site while logged in with TMDB
// (action=link, called from the "My Intersect" modal). The server validates the
// TMDB session against /account — possession of a working session is the proof,
// same trust model as tmdb_auth.js — then mints a personal Siri token. Tokens
// are stored SHA-256-hashed in the siri_tokens collection of the Intersect
// user DB alongside that user's session_id/account_id; a Shortcut sends the
// token as the X-Siri-Token header or ?token= and acts as that user.
//
// Actions:
//   GET/POST ?action=resolve&title=The Bear[&limit=5]        (public; same data as the open search API)
//     -> { ok, match: "exact"|"fuzzy", candidates: [{ media_type, media_id, title, year, label }] }
//   POST ?action=link { session_id }                          (public; self-validating via TMDB)
//     -> { ok, token, username }   (re-linking rotates the token)
//   GET  ?action=whoami          (token) -> { ok, username, account_id }
//   POST ?action=watchlist { media_type, media_id, watchlist?, title?, year? }   (token)
//   POST ?action=rate { media_type, media_id, rating, title?, year? }            (token; 0.5-10, 0.5 steps)
//   POST ?action=unlink          (token) -> revokes the token

import crypto from 'crypto';
import { DataAPIClient } from '@datastax/astra-db-ts';
import { handler as astraHandler } from './astra.js';

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const TMDB_READ_TOKEN = (process.env.TMDB_READ_TOKEN || '').trim();

let siriTokensCollectionPromise = null;
function getTokensCollection() {
  if (siriTokensCollectionPromise) return siriTokensCollectionPromise;
  siriTokensCollectionPromise = (async () => {
    const token = process.env.ASTRA_INTERSECT_APPLICATION_TOKEN;
    const endpoint = process.env.ASTRA_INTERSECT_ENDPOINT;
    if (!token || !endpoint) {
      throw new Error('User-data database is not configured (ASTRA_INTERSECT_* missing)');
    }
    const db = new DataAPIClient(token).db(endpoint);
    try {
      await db.createCollection('siri_tokens');
    } catch (e) {
      if (!/already exists/i.test(e?.message || '')) throw e;
    }
    return db.collection('siri_tokens');
  })();
  return siriTokensCollectionPromise;
}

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

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// Resolves a Siri token to its owner's TMDB credentials, or null.
async function lookupToken(event) {
  const provided = providedToken(event);
  if (!provided) return null;
  const coll = await getTokensCollection();
  const doc = await coll.findOne({ _id: hashToken(provided) });
  if (!doc) return null;
  // Best-effort usage stamp; never block the request on it.
  coll.updateOne({ _id: doc._id }, { $set: { last_used_at: new Date().toISOString() } })
    .catch(() => {});
  return doc;
}

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function tmdbFetch(path, sessionId, options = {}) {
  const url = `${TMDB_BASE_URL}${path}${path.includes('?') ? '&' : '?'}session_id=${encodeURIComponent(sessionId)}`;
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
    .map((r) => {
      const name = r.title || r.name;
      const year = String(r.release_date || r.first_air_date || '').slice(0, 4);
      return {
        media_type: r.content_type,
        media_id: String(r.id),
        title: name,
        year: year || undefined,
        // Ready-made for a Shortcuts "Choose from List" step.
        label: `${name}${year ? ` (${year})` : ''} — ${r.content_type === 'tv' ? 'TV' : 'Movie'}`,
        _popularity: Number(r.popularity) || 0,
      };
    });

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

async function linkToken(event) {
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { ok: false, error: 'Body must be JSON' }); }
  const sessionId = String(body.session_id || '').trim();
  if (!sessionId) return json(400, { ok: false, error: 'Missing session_id' });

  // A session TMDB accepts is proof enough — the caller just completed TMDB auth.
  const account = await tmdbFetch('/account', sessionId);

  const token = crypto.randomBytes(24).toString('base64url');
  const coll = await getTokensCollection();
  // Re-linking rotates: one active token per TMDB account.
  await coll.deleteMany({ account_id: String(account.id) });
  await coll.insertOne({
    _id: hashToken(token),
    account_id: String(account.id),
    username: account.username || '',
    session_id: sessionId,
    created_at: new Date().toISOString(),
  });
  return json(200, { ok: true, token, username: account.username });
}

async function unlinkToken(event, tokenDoc) {
  await (await getTokensCollection()).deleteOne({ _id: tokenDoc._id });
  return json(200, { ok: true, message: 'Siri access revoked.' });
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
  return { mediaType, mediaId, label, body };
}

async function addToWatchlist(event, tokenDoc) {
  const params = readWriteParams(event);
  if (params.error) return json(400, { ok: false, error: params.error });
  const { mediaType, mediaId, label, body } = params;
  const watchlist = body.watchlist !== false;

  await tmdbFetch(`/account/${tokenDoc.account_id}/watchlist`, tokenDoc.session_id, {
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

async function rateTitle(event, tokenDoc) {
  const params = readWriteParams(event);
  if (params.error) return json(400, { ok: false, error: params.error });
  const { mediaType, mediaId, label, body } = params;
  const rating = Number(body.rating);
  if (!Number.isFinite(rating) || rating < 0.5 || rating > 10 || (rating * 2) % 1 !== 0) {
    return json(400, { ok: false, error: 'rating must be between 0.5 and 10 in 0.5 steps' });
  }

  await tmdbFetch(`/${mediaType}/${mediaId}/rating`, tokenDoc.session_id, {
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

  try {
    // Public actions.
    if (action === 'resolve') {
      return await resolveTitle(qs);
    }
    if (action === 'link') {
      if (!TMDB_READ_TOKEN) return json(500, { ok: false, error: 'TMDB_READ_TOKEN not configured on the server' });
      return await linkToken(event);
    }

    // Token-authenticated actions.
    const tokenDoc = await lookupToken(event);
    if (!tokenDoc) {
      return json(401, { ok: false, error: 'Unknown or missing token — link from the site (My Intersect → Siri / Shortcuts)' });
    }
    if (action === 'whoami') {
      return json(200, { ok: true, username: tokenDoc.username, account_id: tokenDoc.account_id });
    }
    if (action === 'watchlist') {
      return await addToWatchlist(event, tokenDoc);
    }
    if (action === 'rate') {
      return await rateTitle(event, tokenDoc);
    }
    if (action === 'unlink') {
      return await unlinkToken(event, tokenDoc);
    }
    return json(400, { ok: false, error: 'action must be one of: resolve, link, whoami, watchlist, rate, unlink' });
  } catch (e) {
    console.error(`[siri] ${action} failed:`, e);
    return json(e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 502, {
      ok: false,
      error: e.message || 'Upstream failure',
    });
  }
}
