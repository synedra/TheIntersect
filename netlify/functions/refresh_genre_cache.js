import { DataAPIClient } from "@datastax/astra-db-ts";
import dotenv from "dotenv";
import { handler as astraHandler } from "./astra.js";

dotenv.config({ override: true });

// Scheduled functions are limited to ~30s, so each run refreshes the stalest entries it can fit
// and the hourly schedule works through the rest of the list.
const REFRESH_AFTER_MS = 20 * 60 * 60 * 1000;
const TIME_BUDGET_MS = 22_000;
const CONCURRENCY = 3;

export const config = { schedule: "@hourly" };

export async function refreshStaleGenreCache({ refreshAfterMs = REFRESH_AFTER_MS, budgetMs = TIME_BUDGET_MS } = {}) {
  const started = Date.now();
  const db = new DataAPIClient(process.env.ASTRA_INTERSECT_APPLICATION_TOKEN).db(process.env.ASTRA_INTERSECT_ENDPOINT);
  const store = db.collection("genre_search_cache");

  const cutoff = new Date(Date.now() - refreshAfterMs).toISOString();
  let stale;
  try {
    stale = await store.find({ updated_at: { $lt: cutoff } }, { projection: { genres: 1, content_types: 1, updated_at: 1 } }).toArray();
  } catch (e) {
    if (/does not exist/i.test(String(e?.message || e))) return { refreshed: 0, remaining: 0 };
    throw e;
  }
  stale.sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));

  let refreshed = 0;
  const queue = [...stale];
  const worker = async () => {
    while (queue.length && Date.now() - started < budgetMs) {
      const entry = queue.shift();
      try {
        const res = await astraHandler({
          queryStringParameters: {
            action: "search",
            genre: entry.genres.join(","),
            content_types: entry.content_types.join(","),
            page: "1",
            page_size: "50",
            refresh: "true"
          }
        });
        if (res.statusCode === 200) refreshed++;
      } catch (e) {
        console.warn(`[refresh_genre_cache] ${entry._id} failed:`, e?.message || e);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { refreshed, remaining: queue.length, stale: stale.length };
}

export default async function () {
  const result = await refreshStaleGenreCache();
  console.log("[refresh_genre_cache]", JSON.stringify(result));
  return new Response(JSON.stringify(result), { status: 200 });
}
