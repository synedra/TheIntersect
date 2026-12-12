#!/usr/bin/env python3
"""
Export a compact autocomplete index for the browser.

Writes public/autocomplete-index.json with the most popular titles, people,
genres, and board games so the frontend can answer most keystrokes locally
(instantly) and only hit the API for long-tail names.

Compact entry format: [typeCode, id, name, score]
Type codes index into the top-level "types" array.

Usage: python3 bin/export_autocomplete_index.py
"""

from __future__ import annotations

import heapq
import json
import math
import os
import sys
from datetime import datetime, timezone

from astrapy import DataAPIClient
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"), override=True)

ASTRA_ENDPOINT = os.getenv("ASTRA_DB_API_ENDPOINT")
ASTRA_TOKEN = os.getenv("ASTRA_DB_APPLICATION_TOKEN")
BOARDGAME_KEYSPACE = os.getenv("ASTRA_BOARDGAME_KEYSPACE", "boardgames")

OUTPUT_PATH = os.path.join(os.path.dirname(__file__), "..", "public", "autocomplete-index.json")

TYPES = ["movie", "tv", "person", "genre", "boardgame"]
TYPE_CODE = {t: i for i, t in enumerate(TYPES)}

MOVIE_MIN_POPULARITY = 2
MOVIE_MAX = 8000
TV_MIN_POPULARITY = 2
TV_MAX = 6000
PERSON_MAX = 15000
BOARDGAME_MAX_RANK = 3000


def top_n(cursor, n, score_fn, entry_fn, label):
    heap = []
    seq = 0
    scanned = 0
    for doc in cursor:
        scanned += 1
        score = score_fn(doc)
        if score is None:
            continue
        seq += 1
        item = (round(float(score), 2), seq, entry_fn(doc, score))
        if len(heap) < n:
            heapq.heappush(heap, item)
        else:
            heapq.heappushpop(heap, item)
        if scanned % 20000 == 0:
            print(f"[{label}] scanned {scanned} docs...")
    print(f"[{label}] done; scanned {scanned}, kept {len(heap)}.")
    return [entry for _, _, entry in sorted(heap, key=lambda e: e[0], reverse=True)]


def main() -> None:
    if not ASTRA_ENDPOINT or not ASTRA_TOKEN:
        raise RuntimeError("Missing ASTRA_DB_API_ENDPOINT or ASTRA_DB_APPLICATION_TOKEN")

    client = DataAPIClient(ASTRA_TOKEN)
    db = client.get_database(ASTRA_ENDPOINT)
    boardgame_db = client.get_database(ASTRA_ENDPOINT, keyspace=BOARDGAME_KEYSPACE)

    media = []

    movies = db.get_collection("movies2026").find(
        {"popularity": {"$gte": MOVIE_MIN_POPULARITY}},
        projection={"title": 1, "popularity": 1, "vote_count": 1},
    )
    media += top_n(
        movies, MOVIE_MAX,
        lambda d: (float(d.get("popularity") or 0) + math.log10(max(1, int(d.get("vote_count") or 0)))) if d.get("title") else None,
        lambda d, s: [TYPE_CODE["movie"], str(d["_id"]), d["title"], round(s, 2)],
        "movies",
    )

    tv = db.get_collection("tvshows2026").find(
        {"popularity": {"$gte": TV_MIN_POPULARITY}},
        projection={"name": 1, "popularity": 1, "vote_count": 1},
    )
    media += top_n(
        tv, TV_MAX,
        lambda d: (float(d.get("popularity") or 0) + math.log10(max(1, int(d.get("vote_count") or 0)))) if d.get("name") else None,
        lambda d, s: [TYPE_CODE["tv"], str(d["_id"]), d["name"], round(s, 2)],
        "tv",
    )

    # People: popularity values are compressed, so scan the whole (small)
    # collection, dedupe by lowercase name, and keep the most popular; score
    # matches the server-side person scoring (10 + popularity).
    people_cursor = db.get_collection("people2026").find(
        {},
        projection={"name": 1, "popularity": 1, "cast_credit_count": 1, "crew_credit_count": 1},
    )
    best_people = {}
    scanned = 0
    for doc in people_cursor:
        scanned += 1
        name = str(doc.get("name") or "").strip()
        if not name:
            continue
        pop = float(doc.get("popularity") or 0)
        credits = int(doc.get("cast_credit_count") or 0) + int(doc.get("crew_credit_count") or 0)
        # Popularity alone is a snapshot; log-scaled credit count rewards long careers.
        score = 10 + pop + 4 * math.log2(1 + credits)
        key = name.lower()
        if score > best_people.get(key, (0.0, ""))[0]:
            best_people[key] = (score, name)
        if scanned % 20000 == 0:
            print(f"[people] scanned {scanned} docs...")
    print(f"[people] done; scanned {scanned}, {len(best_people)} unique names.")
    people_sorted = sorted(best_people.values(), key=lambda e: e[0], reverse=True)[:PERSON_MAX]
    media += [[TYPE_CODE["person"], "", name, round(score, 2)] for score, name in people_sorted]

    genres_cursor = db.get_collection("autocomplete_entries").find(
        {"scope": "media", "type": "genre"},
        projection={"name": 1, "score": 1},
        limit=200,
    )
    seen_genres = set()
    for doc in genres_cursor:
        name = str(doc.get("name") or "").strip()
        if not name or name.lower() in seen_genres:
            continue
        seen_genres.add(name.lower())
        media.append([TYPE_CODE["genre"], "", name, float(doc.get("score") or 8)])

    media.sort(key=lambda e: e[3], reverse=True)

    games_cursor = boardgame_db.get_collection("bgg_board_games").find(
        {"boardgamerank": {"$lte": BOARDGAME_MAX_RANK}},
        projection={"name": 1, "bggid": 1, "boardgamerank": 1, "average": 1, "usersrated": 1},
    )
    boardgames = top_n(
        games_cursor, BOARDGAME_MAX_RANK,
        lambda d: (
            (100000 / float(d["boardgamerank"])) + (float(d.get("average") or 0) * 10)
            + math.log10(max(1, int(d.get("usersrated") or 0)))
        ) if d.get("name") and float(d.get("boardgamerank") or 0) > 0 else None,
        lambda d, s: [TYPE_CODE["boardgame"], str(d.get("bggid") or d["_id"]), d["name"], round(s, 2)],
        "boardgames",
    )

    output = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "types": TYPES,
        "media": media,
        "boardgames": boardgames,
    }

    # generatedAt changes every run; skip the write when the entries are
    # unchanged so CI's diff guard can actually prevent no-op commits/deploys.
    try:
        with open(OUTPUT_PATH, encoding="utf-8") as fh:
            existing = json.load(fh)
    except (OSError, ValueError):
        existing = None
    if existing is not None:
        existing["generatedAt"] = output["generatedAt"]
        if existing == output:
            print(f"Index unchanged ({len(media)} media + {len(boardgames)} boardgame entries); leaving {OUTPUT_PATH} untouched.")
            return

    with open(OUTPUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(output, fh, separators=(",", ":"), ensure_ascii=False)

    size_kb = os.path.getsize(OUTPUT_PATH) / 1024
    print(f"Wrote {len(media)} media + {len(boardgames)} boardgame entries to {OUTPUT_PATH} ({size_kb:.0f} KB).")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(f"Failed to export autocomplete index: {exc}")
        sys.exit(1)
