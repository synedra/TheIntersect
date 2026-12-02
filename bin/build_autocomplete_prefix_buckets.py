#!/usr/bin/env python3
"""
Build hash-style autocomplete prefix buckets in Astra.

Writes one document per (scope, prefix) to the `autocomplete_buckets`
collection so the API can answer common autocomplete prefixes with a single
point read by _id instead of scanning `autocomplete_entries`:

    { _id: "media:jak", scope, prefix, count, items: [top 50 by score], updatedAt }

Buckets are built only for prefixes of 3..5 characters that match at least
MIN_BUCKET_COUNT entries. Rarer prefixes are selective enough that the
entries lookup in netlify/functions/astra.js stays fast without a bucket.

Person entries carry a flat score of 10 in `autocomplete_entries`; this
builder re-scores them using `people2026` popularity so popular actors rank
first inside hot buckets.

Usage: python3 bin/build_autocomplete_prefix_buckets.py
"""

from __future__ import annotations

import heapq
import json
import os
import sys
import tempfile
from datetime import datetime, timezone

from astrapy import DataAPIClient
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"), override=True)

ASTRA_ENDPOINT = os.getenv("ASTRA_DB_API_ENDPOINT")
ASTRA_TOKEN = os.getenv("ASTRA_DB_APPLICATION_TOKEN")

ENTRIES_COLLECTION = "autocomplete_entries"
BUCKETS_COLLECTION = "autocomplete_buckets"
PEOPLE_COLLECTION = "people2026"

BUCKET_SCOPES = ("media", "boardgames")
MIN_PREFIX_LEN = 3
MAX_PREFIX_LEN = 5
MIN_BUCKET_COUNT = 25
MAX_ITEMS_PER_BUCKET = 50
PERSON_BASE_SCORE = 10.0


def load_people_popularity(db) -> dict:
    """Map normalized person name -> popularity for people worth ranking."""
    people = db.get_collection(PEOPLE_COLLECTION)
    popularity_map = {}
    scanned = 0
    cursor = people.find(
        {"popularity": {"$gte": 1}},
        projection={"search_name": 1, "name_lower": 1, "popularity": 1},
    )
    for doc in cursor:
        scanned += 1
        key = doc.get("search_name") or doc.get("name_lower")
        if not key:
            continue
        pop = float(doc.get("popularity") or 0)
        if pop > popularity_map.get(key, 0.0):
            popularity_map[key] = pop
        if scanned % 50000 == 0:
            print(f"[people] scanned {scanned} docs...")
    print(f"[people] done; {scanned} docs, {len(popularity_map)} names with popularity >= 1.")
    return popularity_map


def dump_entries(db, people_popularity: dict, dump_path: str) -> int:
    """Stream the entries collection once into a local JSONL work file."""
    entries = db.get_collection(ENTRIES_COLLECTION)
    written = 0
    scanned = 0
    with open(dump_path, "w", encoding="utf-8") as fh:
        cursor = entries.find(
            {"scope": {"$in": list(BUCKET_SCOPES)}},
            projection={
                "scope": 1, "type": 1, "id": 1, "name": 1, "searchName": 1,
                "score": 1, "popularity": 1, "boardgamerank": 1, "prefixes": 1,
            },
        )
        for doc in cursor:
            scanned += 1
            prefixes = sorted({
                p for p in (doc.get("prefixes") or [])
                if isinstance(p, str) and MIN_PREFIX_LEN <= len(p) <= MAX_PREFIX_LEN
            })
            if not prefixes:
                continue

            score = float(doc.get("score") or 0)
            if doc.get("type") == "person" and score <= PERSON_BASE_SCORE:
                # Legacy flat-score entries: fall back to people2026 popularity.
                score = PERSON_BASE_SCORE + people_popularity.get(doc.get("searchName") or "", 0.0)

            row = {
                "scope": doc.get("scope"),
                "type": doc.get("type"),
                "id": doc.get("id") or "",
                "name": doc.get("name"),
                "searchName": doc.get("searchName"),
                "score": round(score, 4),
                "prefixes": prefixes,
            }
            if doc.get("popularity") is not None:
                row["popularity"] = doc.get("popularity")
            if doc.get("boardgamerank") is not None:
                row["boardgamerank"] = doc.get("boardgamerank")

            fh.write(json.dumps(row, separators=(",", ":")) + "\n")
            written += 1
            if scanned % 100000 == 0:
                print(f"[entries] scanned {scanned} docs...")
    print(f"[entries] done; scanned {scanned}, dumped {written} rows to {dump_path}.")
    return written


def count_prefixes(dump_path: str) -> dict:
    counts = {}
    with open(dump_path, encoding="utf-8") as fh:
        for line in fh:
            row = json.loads(line)
            scope = row["scope"]
            for p in row["prefixes"]:
                key = f"{scope}:{p}"
                counts[key] = counts.get(key, 0) + 1
    hot = sum(1 for c in counts.values() if c >= MIN_BUCKET_COUNT)
    print(f"[count] {len(counts)} distinct (scope, prefix) pairs; {hot} hot buckets (>= {MIN_BUCKET_COUNT} entries).")
    return counts


def build_hot_buckets(dump_path: str, counts: dict) -> dict:
    """Keep a top-N heap per hot bucket; cold prefixes are skipped entirely."""
    buckets = {}
    seq = 0
    with open(dump_path, encoding="utf-8") as fh:
        for line in fh:
            row = json.loads(line)
            scope = row["scope"]
            item = (
                row["score"], row["type"], row["id"], row["name"],
                row.get("searchName"), row.get("popularity"), row.get("boardgamerank"),
            )
            for p in row["prefixes"]:
                key = f"{scope}:{p}"
                if counts.get(key, 0) < MIN_BUCKET_COUNT:
                    continue
                heap = buckets.get(key)
                if heap is None:
                    heap = []
                    buckets[key] = heap
                seq += 1
                entry = (row["score"], seq, item)
                if len(heap) < MAX_ITEMS_PER_BUCKET:
                    heapq.heappush(heap, entry)
                else:
                    heapq.heappushpop(heap, entry)
    print(f"[buckets] built {len(buckets)} hot buckets in memory.")
    return buckets


def write_buckets(db, buckets: dict, counts: dict) -> None:
    try:
        db.create_collection(BUCKETS_COLLECTION)
        print(f"[write] created collection {BUCKETS_COLLECTION}.")
    except Exception:
        pass

    coll = db.get_collection(BUCKETS_COLLECTION)
    print(f"[write] clearing {BUCKETS_COLLECTION}...")
    try:
        coll.delete_many({})
    except Exception as exc:  # noqa: BLE001
        print(f"[write] delete_many failed; continuing insert-only run: {exc}")

    now = datetime.now(timezone.utc).isoformat()
    batch = []
    written = 0

    def flush():
        nonlocal batch, written
        if not batch:
            return
        try:
            coll.insert_many(batch, ordered=False)
        except Exception as exc:  # noqa: BLE001
            if "DOCUMENT_ALREADY_EXISTS" not in str(exc):
                raise
        written += len(batch)
        batch = []

    for key, heap in buckets.items():
        scope, prefix = key.split(":", 1)
        items = []
        for _, _, item in sorted(heap, key=lambda e: e[0], reverse=True):
            score, item_type, item_id, name, search_name, popularity, rank = item
            out = {"type": item_type, "name": name, "score": score}
            if item_id:
                out["id"] = item_id
            if search_name:
                out["searchName"] = search_name
            if popularity is not None:
                out["popularity"] = popularity
            if rank is not None:
                out["boardgamerank"] = rank
            items.append(out)

        batch.append({
            "_id": key,
            "scope": scope,
            "prefix": prefix,
            "count": counts.get(key, len(items)),
            "items": items,
            "updatedAt": now,
        })
        if len(batch) >= 100:
            flush()
            if written % 5000 < 100:
                print(f"[write] inserted {written} buckets...")
    flush()
    print(f"[write] done; {written} buckets written to {BUCKETS_COLLECTION}.")


def main() -> None:
    if not ASTRA_ENDPOINT or not ASTRA_TOKEN:
        raise RuntimeError("Missing ASTRA_DB_API_ENDPOINT or ASTRA_DB_APPLICATION_TOKEN")

    client = DataAPIClient(ASTRA_TOKEN)
    db = client.get_database(ASTRA_ENDPOINT)

    dump_path = os.path.join(tempfile.gettempdir(), "autocomplete_entries_dump.jsonl")

    print("Loading people popularity for person ranking...")
    people_popularity = load_people_popularity(db)

    print("Dumping autocomplete entries to local work file...")
    dump_entries(db, people_popularity, dump_path)

    print("Counting prefix frequencies...")
    counts = count_prefixes(dump_path)

    print("Building hot buckets...")
    buckets = build_hot_buckets(dump_path, counts)

    print("Writing buckets to Astra...")
    write_buckets(db, buckets, counts)

    try:
        os.remove(dump_path)
    except OSError:
        pass
    print("Done.")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(f"Failed to build autocomplete prefix buckets: {exc}")
        sys.exit(1)
