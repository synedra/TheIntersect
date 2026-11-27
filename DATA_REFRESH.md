# Daily Data Refresh

## Daily task (GitHub Actions)

Workflow: [.github/workflows/daily-populate.yml](.github/workflows/daily-populate.yml)

Schedule: daily at `06:15 UTC` (also runnable manually via *Run workflow*,
with optional `lookback_days` / `lookahead_days` inputs for the release
crawl window).

Steps, in order (each populate step is independent — one failure does not
stop the others; the run is marked failed at the end if a core step failed):

1. `bin/update_astra_movies.py` — movies + TV incremental sync from the TMDB
   changes feed (checkpointed in `maintenance_metadata`)
2. `bin/populate_astra_by_date.py` — new movie releases over a recent window
   (default: 14 days back to 30 days ahead; existing documents are skipped)
3. `bin/populate_astra_tv_by_date.py` — same window for TV
4. `bin/populate_astra_people.py` — TMDB people (skips existing)
5. `bin/populate_astra_books.py` — Hardcover books (resumes stored offset;
   skipped when `HARDCOVER_API_TOKEN` is not configured)
6. `bin/populate_astra_authors.py` — Hardcover authors (skips existing;
   skipped without `HARDCOVER_API_TOKEN`)
7. Optional board game refresh from `BOARDGAME_UPDATE_COMMAND`
8. `bin/build_autocomplete_prefix_buckets.py` — rebuilds the
   `autocomplete_buckets` hash-lookup collection used by the API
9. `bin/export_autocomplete_index.py` — regenerates
   `public/autocomplete-index.json` and commits it back to the repo
   (a Git-linked Netlify site deploys it automatically; otherwise run
   `netlify deploy --prod` to ship it)

## Source-of-truth update scripts

- Movies + TV incremental updates: [bin/update_astra_movies.py](bin/update_astra_movies.py)
  - Uses TMDB `/{media_type}/changes` API by date.
  - Writes checkpoints in Astra `maintenance_metadata`:
    - `status_movie.last_date`
    - `status_tv.last_date`

- Movies bulk by date (backfill + daily new releases): [bin/populate_astra_by_date.py](bin/populate_astra_by_date.py)
- TV bulk by date (backfill + daily new releases): [bin/populate_astra_tv_by_date.py](bin/populate_astra_tv_by_date.py)
- People: [bin/populate_astra_people.py](bin/populate_astra_people.py)
- Books: [bin/populate_astra_books.py](bin/populate_astra_books.py)
- Authors: [bin/populate_astra_authors.py](bin/populate_astra_authors.py)

- Boardgames:
  - This repo currently has boardgame maintenance/search scripts, but no built-in daily ingestion script equivalent to TMDB incremental sync.
  - Optional boardgame updater can be injected through `BOARDGAME_UPDATE_COMMAND`.

- Autocomplete:
  - Prefix buckets (API hash lookups): [bin/build_autocomplete_prefix_buckets.py](bin/build_autocomplete_prefix_buckets.py)
  - Browser index: [bin/export_autocomplete_index.py](bin/export_autocomplete_index.py)
  - Full entries rebuild (occasional, slow): [bin/build_autocomplete_buckets.py](bin/build_autocomplete_buckets.py)

## How to check latest update state

Run:

- `npm run data:freshness`

This reads `maintenance_metadata` docs:

- `status_movie`
- `status_tv`
- `status_boardgame`
- `status_daily_refresh`

## Required repository secrets

- `ASTRA_DB_API_ENDPOINT`
- `ASTRA_DB_APPLICATION_TOKEN`
- `OPENAI_API_KEY`
- `TMDB_API_KEY` (v3 — used by the by-date release crawlers)
- `TMDB_READ_TOKEN` (v4 — used by the incremental sync and people loader)

Optional secrets:

- `ASTRA_DB_KEYSPACE`
- `ASTRA_BOARDGAME_KEYSPACE`
- `HARDCOVER_API_TOKEN` (books + authors)
- `BOARDGAME_UPDATE_COMMAND`
