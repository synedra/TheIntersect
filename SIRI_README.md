# Siri / Shortcuts Connector

Voice-control your TMDB watchlist and ratings through The Intersect:
"Hey Siri, Watchlist This" → speak a title → it's on your TMDB watchlist.

The connector is `/.netlify/functions/siri` ([netlify/functions/siri.js](netlify/functions/siri.js)).
Each user gets a personal token linked to their own TMDB account — one shared
shortcut works for everyone.

## How it works

```
"Hey Siri, Watchlist This"
  → Shortcut: Dictate Text ("The Bear")
  → GET  /.netlify/functions/siri?action=resolve&title=The Bear
         → ranked candidates (exact title matches first, most popular version on top)
  → POST /.netlify/functions/siri?action=watchlist
         { token: <your token>, media_type: "tv", media_id: 136315, ... }
  → Shortcut speaks back: "Added The Bear (2022) to your watchlist."
```

## One-time setup (each user)

1. Log in to the site with **TMDB**.
2. Open **My Intersect** (your lists modal) → scroll to **📲 Siri / Shortcuts**.
3. Click **Enable Siri / Shortcuts** — the server validates your TMDB session
   and mints a personal token.
4. **Copy** the token and paste it into the `Token` text block at the top of
   each shortcut (below). Treat it like a password: anyone holding it can
   edit your watchlist and ratings.
   - **Regenerate** rotates the token (old one dies immediately).
   - **Disable** revokes it entirely.

No Netlify env vars are needed for the connector itself — tokens live
(SHA-256 hashed) in the `siri_tokens` collection of the Intersect user DB
(`ASTRA_INTERSECT_ENDPOINT` / `ASTRA_INTERSECT_APPLICATION_TOKEN`, already
used by `user_data.js`).

## Build the shortcuts

Do this in the Shortcuts app (iPhone or Mac — they sync via iCloud). The
shortcut's name is its voice trigger.

### "Watchlist This"

1. **Dictate Text** — language: your locale. (The title you speak.)
2. **Text** — your token. (Name it `Token` for reuse.)
3. **Get Contents of URL**
   - URL: `https://theintersect.netlify.app/.netlify/functions/siri?action=resolve&title=` + *Dictated Text*
   - Method: GET
   - Header: `X-Siri-Token` = *Token*
4. **Get Dictionary Value** — key `candidates` from the result.
5. **Get Item from List** — *First Item*.
   (Optional: use **Choose from List** instead — each candidate has a
   ready-made `label` like "Pride and Prejudice (2026) — TV" — when you want
   to pick the version yourself.)
6. **Get Contents of URL**
   - URL: `https://theintersect.netlify.app/.netlify/functions/siri?action=watchlist`
   - Method: POST, Request Body: JSON
   - Header: `X-Siri-Token` = *Token*
   - JSON fields: `media_type` = item's `media_type`, `media_id` = item's
     `media_id`, `title` = item's `title`, `year` = item's `year`
7. **Get Dictionary Value** — key `message`.
8. **Speak Text** — the message. ("Added The Bear (2022) to your watchlist.")

Test with the ▶ button in the app first, then hands-free:
"Hey Siri, Watchlist This."

### "Rate This"

Same as above, with two changes:

- After step 1, add **Ask for Input** (type: Number) — the rating.
  TMDB uses a 0.5–10 scale, so say "8", not "4 stars".
- POST to `?action=rate` with `media_type`, `media_id`, `rating`
  (the Ask-for-Input result), plus `title`/`year` for the spoken message.

Response: "Rated The Bear (2022) 8 out of 10."

## API reference

| Action | Auth | Notes |
|---|---|---|
| `GET ?action=resolve&title=…[&limit=5]` | public | Returns `{ ok, match: "exact"\|"fuzzy", candidates: [{ media_type, media_id, title, year, label }] }`. Same catalog as the open search API. |
| `POST ?action=link { session_id }` | public | Mints/rotates a token; validates the TMDB session with TMDB itself. Called by the site UI. |
| `GET ?action=whoami` | token | `{ ok, username, account_id }` — setup sanity check. |
| `POST ?action=watchlist { media_type, media_id, watchlist?, title?, year? }` | token | `watchlist: false` removes instead of adding. |
| `POST ?action=rate { media_type, media_id, rating, title?, year? }` | token | `rating`: 0.5–10 in 0.5 steps. |
| `POST ?action=unlink` | token | Revokes the token. |

Auth: send the token as the `X-Siri-Token` header (preferred) or `?token=`
query param. Errors come back as `{ ok: false, error: "…" }` with a suitable
HTTP status (401 for unknown/missing token, 400 for bad params, 502 for
upstream TMDB failures).

## Troubleshooting

- **401 "Unknown or missing token"** — the token in the shortcut doesn't match
  (regenerated since?) or was never created. Re-copy from My Intersect.
- **`whoami` works but watchlist/rate fails with a TMDB error** — your stored
  TMDB session was revoked (e.g. you changed your TMDB password or logged out
  everywhere). On the site: log out, log back in, then hit **Regenerate** to
  store the fresh session.
- **Wrong version of a title** — `resolve` ranks by popularity; add the
  **Choose from List** step (step 5 above) to pick explicitly.
