#!/usr/bin/env python3
"""Add Hardcover authors to the people2026 collection.

Authors are pulled in order of follower count. If a TMDB person with the same
name already exists and is a writer, the Hardcover data is merged into that
document; otherwise a new `hc:<id>` document is created.

Usage:
  python3 bin/populate_astra_authors.py --limit 20000
"""
import argparse
import os
import time
from datetime import datetime, timezone

import requests
from astrapy import DataAPIClient
from dotenv import load_dotenv
from openai import OpenAI

load_dotenv()

HARDCOVER_API_URL = os.getenv("HARDCOVER_API_URL", "https://api.hardcover.app/v1/graphql")
HARDCOVER_TOKEN = (os.getenv("HARDCOVER_API_TOKEN") or "").replace("Bearer ", "").strip()
ASTRA_DB_API_ENDPOINT = os.getenv("ASTRA_DB_API_ENDPOINT")
ASTRA_DB_APPLICATION_TOKEN = os.getenv("ASTRA_DB_APPLICATION_TOKEN")
COLLECTION_NAME = "people2026"
PAGE_SIZE = 100
EMBEDDING_MODEL = "text-embedding-3-small"
MIN_SECONDS_BETWEEN_REQUESTS = 1.1  # Hardcover allows 60 requests/minute

AUTHORS_QUERY = """
query($limit: Int!, $offset: Int!) {
  authors(
    where: {canonical_id: {_is_null: true}, state: {_eq: "active"}},
    order_by: [{users_count: desc}, {id: asc}], limit: $limit, offset: $offset
  ) {
    id name slug bio books_count users_count born_date born_year death_date death_year
    location cached_image alternate_names links identifiers
  }
}
"""


def gql(variables, retries=5):
    for attempt in range(retries):
        try:
            response = requests.post(
                HARDCOVER_API_URL,
                headers={"Authorization": f"Bearer {HARDCOVER_TOKEN}", "Content-Type": "application/json"},
                json={"query": AUTHORS_QUERY, "variables": variables},
                timeout=60,
            )
            if response.status_code == 429:
                time.sleep(15 * (attempt + 1))
                continue
            response.raise_for_status()
            payload = response.json()
            if payload.get("errors"):
                raise RuntimeError("; ".join(e.get("message", str(e)) for e in payload["errors"]))
            return payload["data"]["authors"]
        except (requests.RequestException, RuntimeError) as exc:
            if attempt == retries - 1:
                raise
            print(f"warning: Hardcover request failed ({exc}); retrying")
            time.sleep(5 * (attempt + 1))


def hardcover_fields(author):
    image = (author.get("cached_image") or {}).get("url")
    links = [l for l in (author.get("links") or []) if l.get("url")]
    return {
        "hardcover_id": author["id"],
        "hardcover_slug": author.get("slug"),
        "hardcover_url": f"https://hardcover.app/authors/{author['slug']}" if author.get("slug") else None,
        "books_count": author.get("books_count") or 0,
        "followers_count": author.get("users_count") or 0,
        "image_url": image,
        "links": [{"title": l.get("display_name") or l.get("title"), "url": l["url"]} for l in links[:6]],
    }


def build_new_document(author):
    name = author["name"]
    alt = [n for n in (author.get("alternate_names") or []) if n and n.lower() != name.lower()][:10]
    doc = {
        "_id": f"hc:{author['id']}",
        "type": "person",
        "name": name,
        "name_lower": name.lower(),
        "search_name": " ".join(name.lower().split()),
        "also_known_as": alt,
        "biography": author.get("bio") or "",
        "birthday": author.get("born_date") or (str(author["born_year"]) if author.get("born_year") else None),
        "deathday": author.get("death_date") or (str(author["death_year"]) if author.get("death_year") else None),
        "place_of_birth": author.get("location"),
        "known_for_department": "Writing",
        "popularity": None,
        "roles": ["author"],
        "cast_credit_count": 0,
        "crew_credit_count": 0,
        "cast_credits": [],
        "crew_credits": [],
        "indexed_at": datetime.now(timezone.utc).isoformat(),
    }
    doc.update(hardcover_fields(author))
    return doc


def embedding_text(doc):
    parts = [f"Name: {doc['name']}", "Roles: author"]
    if doc.get("place_of_birth"):
        parts.append(f"Born in: {doc['place_of_birth']}")
    if doc.get("birthday"):
        parts.append(f"Born: {doc['birthday']}")
    if doc.get("also_known_as"):
        parts.append(f"Also known as: {', '.join(doc['also_known_as'][:5])}")
    if doc.get("biography"):
        parts.append(f"Biography: {doc['biography'][:1500]}")
    return "\n".join(parts)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, default=20000, help="Number of top authors to process")
    parser.add_argument("--offset", type=int, default=0)
    args = parser.parse_args()

    for name, value in [("HARDCOVER_API_TOKEN", HARDCOVER_TOKEN), ("ASTRA_DB_API_ENDPOINT", ASTRA_DB_API_ENDPOINT),
                        ("ASTRA_DB_APPLICATION_TOKEN", ASTRA_DB_APPLICATION_TOKEN),
                        ("OPENAI_API_KEY", os.getenv("OPENAI_API_KEY"))]:
        if not value:
            raise SystemExit(f"Missing {name}")

    openai_client = OpenAI(api_key=os.getenv("OPENAI_API_KEY"))
    people = DataAPIClient(ASTRA_DB_APPLICATION_TOKEN).get_database(ASTRA_DB_API_ENDPOINT).get_collection(COLLECTION_NAME)

    offset, merged, created, skipped = args.offset, 0, 0, 0
    end = args.offset + args.limit
    while offset < end:
        started = time.time()
        authors = gql({"limit": min(PAGE_SIZE, end - offset), "offset": offset})
        if not authors:
            break
        authors = [a for a in authors if a.get("name")]
        offset += PAGE_SIZE

        names = list({a["name"].lower() for a in authors})
        existing = {}
        for doc in people.find({"name_lower": {"$in": names}},
                               projection={"name_lower": 1, "roles": 1, "known_for_department": 1,
                                           "biography": 1, "popularity": 1, "hardcover_id": 1}):
            existing.setdefault(doc["name_lower"], []).append(doc)

        new_docs = []
        for author in authors:
            matches = existing.get(author["name"].lower(), [])
            if any(m.get("hardcover_id") == author["id"] for m in matches):
                skipped += 1
                continue
            writers = [m for m in matches if "writer" in (m.get("roles") or []) or m.get("known_for_department") == "Writing"]
            if writers:
                target = max(writers, key=lambda m: m.get("popularity") or 0)
                update = hardcover_fields(author)
                update["roles"] = sorted(set((target.get("roles") or []) + ["author"]))
                if not target.get("biography") and author.get("bio"):
                    update["biography"] = author["bio"]
                people.update_one({"_id": target["_id"]}, {"$set": update})
                merged += 1
            elif not any(m.get("hardcover_id") for m in matches) or not matches:
                new_docs.append(build_new_document(author))

        if new_docs:
            vectors = openai_client.embeddings.create(model=EMBEDDING_MODEL, input=[embedding_text(d) for d in new_docs])
            for doc, item in zip(new_docs, vectors.data):
                doc["$vector"] = item.embedding
            people.insert_many(new_docs, ordered=False)
            created += len(new_docs)

        print(f"offset {offset:,} | merged {merged:,} | created {created:,} | skipped {skipped:,}", flush=True)
        time.sleep(max(0, MIN_SECONDS_BETWEEN_REQUESTS - (time.time() - started)))

    print(f"Done. merged {merged:,}, created {created:,}, skipped {skipped:,}")


if __name__ == "__main__":
    main()
