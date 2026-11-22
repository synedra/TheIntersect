#!/usr/bin/env python3
"""
Load TMDB people into the Astra `people2026` collection.

Person IDs come from TMDB's daily export (people with popularity >= --min-popularity);
details and credits come from /person/{id}?append_to_response=combined_credits,external_ids.
Each document gets a vector built from the biography and credits. Safe to re-run: existing
people are skipped.

Usage:
  python3 bin/populate_astra_people.py --min-popularity 0.5
  python3 bin/populate_astra_people.py --limit 20     # quick test
"""
import argparse
import gzip
import json
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import requests
from astrapy import DataAPIClient
from astrapy.info import CollectionDefinition
from dotenv import load_dotenv
from openai import OpenAI

load_dotenv()

TMDB_READ_TOKEN = os.getenv("TMDB_READ_TOKEN")
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")
ASTRA_DB_API_ENDPOINT = os.getenv("ASTRA_DB_API_ENDPOINT")
ASTRA_DB_APPLICATION_TOKEN = os.getenv("ASTRA_DB_APPLICATION_TOKEN")
for name, value in [("TMDB_READ_TOKEN", TMDB_READ_TOKEN), ("OPENAI_API_KEY", OPENAI_API_KEY),
                    ("ASTRA_DB_API_ENDPOINT", ASTRA_DB_API_ENDPOINT),
                    ("ASTRA_DB_APPLICATION_TOKEN", ASTRA_DB_APPLICATION_TOKEN)]:
    if not value:
        raise ValueError(f"{name} not found in .env file")

TMDB_BASE_URL = "https://api.themoviedb.org/3"
COLLECTION_NAME = "people2026"
EMBEDDING_MODEL = "text-embedding-3-small"
EMBEDDING_DIMENSIONS = 1536
WORKERS = 8
BATCH_SIZE = 50
MAX_CREDITS_STORED = 40
BIO_EMBED_CHARS = 1500
# Astra caps a database at 100 indexes, so only index the fields searched or sorted on.
INDEXED_FIELDS = ["name_lower", "tmdb_id", "hardcover_id", "roles", "known_for_department", "popularity"]
CREW_JOBS = {"Director", "Writer", "Screenplay", "Story", "Creator", "Producer", "Executive Producer",
             "Original Music Composer", "Director of Photography", "Editor"}

openai_client = OpenAI(api_key=OPENAI_API_KEY)
session = requests.Session()
session.headers.update({"Authorization": f"Bearer {TMDB_READ_TOKEN}", "accept": "application/json"})


def download_export(path="/tmp/tmdb_person_ids.json"):
    for days_back in range(1, 5):
        day = (datetime.now(timezone.utc) - timedelta(days=days_back)).strftime("%m_%d_%Y")
        response = requests.get(f"http://files.tmdb.org/p/exports/person_ids_{day}.json.gz", stream=True, timeout=120)
        if response.status_code == 200:
            with open(path, "wb") as out:
                out.write(gzip.decompress(response.content))
            return path
    raise RuntimeError("Could not download the TMDB person export")


def select_people(path, min_popularity):
    people = []
    with open(path) as handle:
        for line in handle:
            row = json.loads(line)
            if not row.get("adult") and (row.get("popularity") or 0) >= min_popularity:
                people.append(row["id"])
    return people


def tmdb_get(person_id):
    for attempt in range(5):
        try:
            response = session.get(
                f"{TMDB_BASE_URL}/person/{person_id}",
                params={"append_to_response": "combined_credits,external_ids"},
                timeout=30,
            )
            if response.status_code == 404:
                return None
            if response.status_code == 429:
                time.sleep(int(response.headers.get("Retry-After", "2")))
                continue
            response.raise_for_status()
            return response.json()
        except requests.RequestException:
            if attempt == 4:
                return None
            time.sleep(2 * (attempt + 1))
    return None


def year_of(item):
    return str(item.get("release_date") or item.get("first_air_date") or "")[:4]


def build_credits(person):
    combined = person.get("combined_credits") or {}
    cast = sorted(combined.get("cast") or [], key=lambda c: c.get("popularity") or 0, reverse=True)
    crew = [c for c in combined.get("crew") or [] if c.get("job") in CREW_JOBS]
    crew.sort(key=lambda c: c.get("popularity") or 0, reverse=True)

    def entry(c, role_key, role):
        return {
            "id": c.get("id"),
            "type": "tv" if c.get("media_type") == "tv" else "movie",
            "title": c.get("title") or c.get("name"),
            "year": year_of(c),
            role_key: role,
        }

    return (
        [entry(c, "character", c.get("character")) for c in cast[:MAX_CREDITS_STORED]],
        [entry(c, "job", c.get("job")) for c in crew[:MAX_CREDITS_STORED]],
        len(cast),
        len(combined.get("crew") or []),
    )


def normalize_name(value):
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", str(value or "").lower())).strip()


def build_document(person):
    cast_credits, crew_credits, cast_count, crew_count = build_credits(person)
    external = person.get("external_ids") or {}
    roles = []
    if cast_count:
        roles.append("actor")
    for credit in crew_credits:
        role = {"Director": "director", "Creator": "creator"}.get(credit["job"])
        if role and role not in roles:
            roles.append(role)
    if any(c["job"] in ("Writer", "Screenplay", "Story") for c in crew_credits) and "writer" not in roles:
        roles.append("writer")
    if any(c["job"] in ("Producer", "Executive Producer") for c in crew_credits) and "producer" not in roles:
        roles.append("producer")

    return {
        "_id": f"tmdb:{person['id']}",
        "type": "person",
        "tmdb_id": person["id"],
        "name": person.get("name"),
        "name_lower": (person.get("name") or "").lower(),
        "search_name": normalize_name(person.get("name")),
        "also_known_as": (person.get("also_known_as") or [])[:10],
        "biography": person.get("biography") or "",
        "birthday": person.get("birthday"),
        "deathday": person.get("deathday"),
        "place_of_birth": person.get("place_of_birth"),
        "gender": person.get("gender"),
        "known_for_department": person.get("known_for_department"),
        "popularity": person.get("popularity"),
        "profile_path": person.get("profile_path"),
        "homepage": person.get("homepage"),
        "imdb_id": person.get("imdb_id") or external.get("imdb_id"),
        "external_ids": {k: v for k, v in external.items() if v and k != "id"},
        "roles": roles,
        "cast_credit_count": cast_count,
        "crew_credit_count": crew_count,
        "cast_credits": cast_credits,
        "crew_credits": crew_credits,
        "indexed_at": datetime.now(timezone.utc).isoformat(),
    }


def build_embedding_text(doc):
    parts = [f"Name: {doc['name']}"]
    if doc["roles"]:
        parts.append(f"Roles: {', '.join(doc['roles'])}")
    if doc.get("known_for_department"):
        parts.append(f"Known for: {doc['known_for_department']}")
    if doc.get("place_of_birth"):
        parts.append(f"Born in: {doc['place_of_birth']}")
    if doc.get("birthday"):
        parts.append(f"Born: {doc['birthday']}")
    if doc["also_known_as"]:
        parts.append(f"Also known as: {', '.join(doc['also_known_as'][:5])}")
    if doc["cast_credits"]:
        parts.append("Acting credits: " + "; ".join(
            f"{c['title']} ({c['year']})" + (f" as {c['character']}" if c.get("character") else "")
            for c in doc["cast_credits"][:15]))
    if doc["crew_credits"]:
        parts.append("Crew credits: " + "; ".join(
            f"{c['title']} ({c['year']}) {c['job']}" for c in doc["crew_credits"][:15]))
    if doc["biography"]:
        parts.append(f"Biography: {doc['biography'][:BIO_EMBED_CHARS]}")
    return "\n".join(parts)


def embed_batch(texts):
    for attempt in range(5):
        try:
            response = openai_client.embeddings.create(model=EMBEDDING_MODEL, input=texts)
            return [item.embedding for item in response.data]
        except Exception as exc:
            if attempt == 4:
                raise
            print(f"⚠️  Embedding request failed ({exc}); retrying...")
            time.sleep(5 * (attempt + 1))


def init_collection():
    database = DataAPIClient(ASTRA_DB_APPLICATION_TOKEN).get_database(ASTRA_DB_API_ENDPOINT)
    if COLLECTION_NAME not in database.list_collection_names():
        database.create_collection(
            COLLECTION_NAME,
            definition=CollectionDefinition.builder()
            .set_vector_dimension(EMBEDDING_DIMENSIONS)
            .set_vector_metric("cosine")
            .set_indexing("allow", INDEXED_FIELDS)
            .set_lexical({}, enabled=False)
            .build(),
        )
        print(f"✅ Created collection {COLLECTION_NAME}")
    return database.get_collection(COLLECTION_NAME)


def existing_ids(collection, ids):
    found = set()
    for i in range(0, len(ids), 100):
        chunk = [f"tmdb:{x}" for x in ids[i:i + 100]]
        for doc in collection.find({"_id": {"$in": chunk}}, projection={"_id": 1}):
            found.add(doc["_id"])
    return found


def main():
    parser = argparse.ArgumentParser(description="Load TMDB people into Astra")
    parser.add_argument("--min-popularity", type=float, default=0.5, help="TMDB popularity cutoff (default 0.5, about 52k people)")
    parser.add_argument("--limit", type=int, default=0, help="Only process this many people (testing)")
    args = parser.parse_args()

    collection = init_collection()
    print("Downloading TMDB person export...")
    ids = select_people(download_export(), args.min_popularity)
    if args.limit:
        ids = ids[:args.limit]
    print(f"{len(ids):,} people with popularity >= {args.min_popularity}")

    inserted = skipped = missing = 0
    started = time.time()
    with ThreadPoolExecutor(WORKERS) as pool:
        for i in range(0, len(ids), BATCH_SIZE):
            batch = ids[i:i + BATCH_SIZE]
            have = existing_ids(collection, batch)
            todo = [x for x in batch if f"tmdb:{x}" not in have]
            skipped += len(batch) - len(todo)
            people = [p for p in pool.map(tmdb_get, todo) if p]
            missing += len(todo) - len(people)
            if people:
                docs = [build_document(p) for p in people]
                for doc, vector in zip(docs, embed_batch([build_embedding_text(d) for d in docs])):
                    doc["$vector"] = vector
                collection.insert_many(docs, ordered=False)
                inserted += len(docs)
            done = i + len(batch)
            rate = done / max(time.time() - started, 1)
            print(f"{done:,}/{len(ids):,} | inserted {inserted:,} | existing {skipped:,} | missing {missing:,} | {rate:.1f}/s", flush=True)

    print(f"Done. Inserted {inserted:,}, existing {skipped:,}, missing {missing:,}")


if __name__ == "__main__":
    main()
