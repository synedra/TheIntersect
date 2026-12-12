import { DataAPIClient } from "@datastax/astra-db-ts";
import fetch from "node-fetch";
import dotenv from "dotenv";

dotenv.config({ override: true });

const EMBEDDING_MODEL = "text-embedding-3-small"; 

// Instantiate client globally to reuse connection across invocations
const client = new DataAPIClient(process.env.ASTRA_DB_APPLICATION_TOKEN);
const db = client.db(process.env.ASTRA_DB_API_ENDPOINT);

// Genre combinations are persisted in the intersect database the first time they are searched,
// then served from there for a day (one fast lookup instead of paging through hundreds of rows).
// Entries are re-computed daily by refresh_genre_cache; the longer TTL only covers a missed refresh.
const GENRE_STORE_TTL_MS = 48 * 60 * 60 * 1000;
const GENRE_STORE_WINDOW = 120;
function getGenreStoreDb() {
  if (!process.env.ASTRA_INTERSECT_APPLICATION_TOKEN || !process.env.ASTRA_INTERSECT_ENDPOINT) return null;
  return new DataAPIClient(process.env.ASTRA_INTERSECT_APPLICATION_TOKEN).db(process.env.ASTRA_INTERSECT_ENDPOINT);
}
const isMissingCollection = (e) => /does not exist/i.test(String(e?.message || e));

// In-memory cache for discover results
let discoverCache = {};
// In-memory cache for genre searches
let genreCache = {};
// In-memory cache for autocomplete responses
const AUTOCOMPLETE_CACHE_TTL_MS = 20_000;
const AUTOCOMPLETE_MIN_QUERY_LEN = 3;
const autocompleteResponseCache = new Map();

function getAutocompleteCacheKey({ scope, query, limit }) {
  return `${scope}:${query}:${limit}`;
}

function getCachedAutocomplete(cacheKey) {
  const cached = autocompleteResponseCache.get(cacheKey);
  if (!cached) return null;
  if ((Date.now() - cached.ts) > AUTOCOMPLETE_CACHE_TTL_MS) {
    autocompleteResponseCache.delete(cacheKey);
    return null;
  }
  return cached.payload;
}

function setCachedAutocomplete(cacheKey, payload) {
  // Never cache empty payloads: they may be the product of a hibernated
  // database rather than a true negative.
  if (!Array.isArray(payload?.results) || payload.results.length === 0) return;

  autocompleteResponseCache.set(cacheKey, {
    ts: Date.now(),
    payload
  });

  if (autocompleteResponseCache.size > 500) {
    const oldestKey = autocompleteResponseCache.keys().next().value;
    if (oldestKey) autocompleteResponseCache.delete(oldestKey);
  }
}

// Hibernated/paused Astra databases surface as timeouts and connection errors.
function isDbUnavailableError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return /timed? ?out|timeout|econn|socket|network|fetch failed|service unavailable|unavailable|hibernat|resum|503|getaddrinfo/.test(msg);
}

function dbUnavailableResponse() {
  return {
    statusCode: 503,
    headers: { 'Retry-After': '300' },
    body: JSON.stringify({
      error: 'database_unavailable',
      message: 'The database is waking up. Please try again in about 5 minutes.',
      retry_after_seconds: 300
    })
  };
}

function normalizeAutocompleteQuery(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeAutocomplete(value) {
  return normalizeAutocompleteQuery(value).split(' ').filter(Boolean);
}

function isTokenWindowPrefixMatch(name, query) {
  const nameTokens = tokenizeAutocomplete(name);
  const queryTokens = tokenizeAutocomplete(query);
  if (queryTokens.length === 0 || nameTokens.length < queryTokens.length) return false;

  for (let start = 0; start <= (nameTokens.length - queryTokens.length); start += 1) {
    let ok = true;
    for (let i = 0; i < queryTokens.length; i += 1) {
      if (!nameTokens[start + i].startsWith(queryTokens[i])) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }

  return false;
}

// "Pride & Prejudice" and "Pride and Prejudice" are the same title to users.
// Normalization strips "&", so also compare with "and" tokens removed from
// both sides to make the two forms interchangeable.
function stripAutocompleteAnd(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\band\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getAutocompleteLexicalFlags(name, query) {
  const n = String(name || '').toLowerCase();
  const q = String(query || '').toLowerCase();
  const nNoAnd = stripAutocompleteAnd(name);
  const qNoAnd = stripAutocompleteAnd(query);
  const fuzzy = qNoAnd.length >= AUTOCOMPLETE_MIN_QUERY_LEN;
  return {
    starts: n.startsWith(q) || (fuzzy && nNoAnd.startsWith(qNoAnd)),
    tokenPrefix: isTokenWindowPrefixMatch(n, q) || (fuzzy && isTokenWindowPrefixMatch(nNoAnd, qNoAnd)),
    contains: n.includes(q) || (fuzzy && nNoAnd.includes(qNoAnd))
  };
}

function getAutocompleteTypeScope(scope) {
  const normalizedScope = String(scope || '').toLowerCase();
  if (normalizedScope === 'movies' || normalizedScope === 'movie') {
    return { storageScopes: ['movies', 'media'], allowedTypes: new Set(['movie', 'person', 'genre']) };
  }
  if (normalizedScope === 'tvshows' || normalizedScope === 'tvshow' || normalizedScope === 'tv') {
    return { storageScopes: ['tvshows', 'media'], allowedTypes: new Set(['tv', 'tvshow', 'person', 'genre']) };
  }
  if (normalizedScope === 'boardgames' || normalizedScope === 'boardgame') {
    return { storageScopes: ['boardgames'], allowedTypes: new Set(['boardgame']) };
  }
  if (normalizedScope === 'books' || normalizedScope === 'book') {
    return { storageScopes: ['books'], allowedTypes: new Set(['book', 'person', 'genre']) };
  }
  if (normalizedScope === 'all') {
    return { storageScopes: ['all'], allowedTypes: null };
  }
  return { storageScopes: ['media'], allowedTypes: new Set(['movie', 'tv', 'tvshow', 'person', 'genre']) };
}

// Astra returns stored vectors as DataAPIVector objects; sorting needs a plain number array.
function toVectorArray(vector) {
  if (!vector) return null;
  if (Array.isArray(vector)) return vector;
  if (typeof vector.asArray === 'function') return vector.asArray();
  if (Array.isArray(vector._vector)) return vector._vector;
  if (Array.isArray(vector.data)) return vector.data;
  return null;
}

async function generateEmbedding(text) {
  const response = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ model: EMBEDDING_MODEL, input: text })
  });
  
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "OpenAI error");
  return data.data[0].embedding;
}

function getCollection(collInfo) {
  if (collInfo.keyspace) {
    const keyspaceEnvVar = collInfo.keyspace === 'boardgames' 
      ? (process.env.ASTRA_BOARDGAME_KEYSPACE || 'boardgames') 
      : collInfo.keyspace;
    
    const dbInstance = client.db(process.env.ASTRA_DB_API_ENDPOINT, { 
      keyspace: keyspaceEnvVar
    });
    console.log(`[getCollection] Using keyspace: ${keyspaceEnvVar} for collection: ${collInfo.name}`);
    return dbInstance.collection(collInfo.name);
  }
  return db.collection(collInfo.name);
}

async function queryCollections(db, collections, finalFilter, searchQuery, limit) {
  const promises = collections.map(async (collInfo) => {
    try {
      const collection = getCollection(collInfo);

      console.log(`[Astra Call] Collection: ${collInfo.name} ${collInfo.keyspace ? `(keyspace: ${collInfo.keyspace})` : ''}`);
      console.log(`Filter:`, JSON.stringify(finalFilter));
      console.log(`Options:`, JSON.stringify(searchQuery || { limit }));

      const options = { ...(searchQuery || { limit }), projection: { $vector: 0 } };

      let results;
      if (searchQuery) {
        if (Object.keys(finalFilter).length > 0) {
          console.log("Using filter with vector search");
          results = await collection.find(finalFilter, options).toArray();
        } else {
          console.log("Using vector search without filter");
          results = await collection.find({}, options).toArray();
        }
      } else {
        results = await collection.find(finalFilter, options).toArray();
      }
      
      console.log(`[Astra Call] Retrieved ${results.length} results from ${collInfo.name}`);
      
      return results.map(r => {
        r.content_type = collInfo.type;
        return r;
      });
    } catch (e) {
      console.error(`Error querying ${collInfo.name}:`, e);
      console.error(`Error details:`, e.message, e.stack);
      return [];
    }
  });

  const resultsArrays = await Promise.all(promises);
  return resultsArrays.flat();
}

async function countCollectionDocuments(collection, filter = {}, upperBound = 10000) {
  try {
    const count = await collection.countDocuments(filter, { upperBound });
    return Number(count) || 0;
  } catch (e) {
    console.warn('[Count] Failed countDocuments, falling back to 0:', e?.message || e);
    return 0;
  }
}

async function countCollections(collections, filter = {}, upperBound = 10000) {
  const counts = await Promise.all(
    collections.map(async (collInfo) => {
      try {
        const collection = getCollection(collInfo);
        return await countCollectionDocuments(collection, filter, upperBound);
      } catch {
        return 0;
      }
    })
  );
  return counts.reduce((sum, n) => sum + n, 0);
}

async function estimatedCollectionDocuments(collection) {
  try {
    const estimated = await collection.estimatedDocumentCount();
    return Number(estimated) || 0;
  } catch (e) {
    console.warn('[Count] estimatedDocumentCount failed:', e?.message || e);
    return 0;
  }
}

export async function handler(event) {
  const qs = event.queryStringParameters || {};
  const action = qs.action;
  
  // Read settings from query parameters
  const showSimilar = qs.show_similar === "true";
  
  // Client and db are now global
  
  const contentTypesParam = qs.content_types || "movies";
  const contentTypes = contentTypesParam.split(',').map(t => t.trim());
  const collections = [];
  if (contentTypes.includes('movies')) collections.push({ name: 'movies2026', type: 'movie' });
  if (contentTypes.includes('tvshows')) collections.push({ name: 'tvshows2026', type: 'tv' });
  if (contentTypes.includes('boardgames')) collections.push({ name: 'bgg_board_games', type: 'boardgame', keyspace: 'boardgames' });
  if (contentTypes.includes('books')) collections.push({ name: 'books2026', type: 'book' });
  if (collections.length === 0) collections.push({ name: 'movies2026', type: 'movie' });
  
  const moviesCollection = db.collection('movies2026');
  const autocompleteEntriesCollection = db.collection('autocomplete_entries');
  const autocompleteBucketsCollection = db.collection('autocomplete_buckets');

  try {
    switch (action) {
      case "search": {
        let query = qs.query ? decodeURIComponent(qs.query) : "";
        const page = Math.max(1, parseInt(qs.page, 10) || 1);
        const pageSize = Math.min(50, Math.max(1, parseInt(qs.page_size || qs.limit, 10) || 20));
        const offset = (page - 1) * pageSize;
        const fetchLimit = Math.min(offset + pageSize + 1, 10000);

        const buildPagedResponse = (items, explicitTotal = null) => {
          const mapped = items.map(r => ({ ...r, id: r._id }));
          const totalResults = explicitTotal != null ? Number(explicitTotal) : mapped.length;
          const totalPages = Math.max(1, Math.ceil(totalResults / pageSize));
          const start = offset;
          const end = offset + pageSize;
          const hasMore = page < totalPages;
          const pageItems = mapped.slice(start, end);

          return {
            results: pageItems,
            page,
            page_size: pageSize,
            total_results: totalResults,
            total_pages: totalPages,
            has_more: hasMore
          };
        };
        
        // Helper for splitting list params
        const safeDecode = (value) => {
          if (value == null) return "";
          const text = String(value);
          try {
            return decodeURIComponent(text);
          } catch {
            // Tolerate malformed sequences like "%C" from client logs.
            // Decode valid chunks only and keep the rest as literal text.
            return text.replace(/%[0-9A-Fa-f]{2}/g, (m) => {
              try {
                return decodeURIComponent(m);
              } catch {
                return m;
              }
            });
          }
        };

        const getList = (param) => {
          if (!param) return [];
          const decoded = safeDecode(param)
            // tolerate malformed delimiter encodings seen in logs
            .replace(/%2C/gi, ',')
            .replace(/%0C/gi, ',')
            .replace(/%C(?=[^0-9A-Fa-f]|$)/gi, ',')
            .replace(/\u000c/g, ',');

          return decoded
            .split(/[;,]+/)
            .map(s => String(s)
              .replace(/[\u0000-\u001F\u007F]+/g, ' ')
              .replace(/\s+/g, ' ')
              .trim())
            .filter(Boolean);
        };

        // Hoist variable declarations for cache checking
        const dedupeList = (arr) => {
          const seen = new Set();
          const out = [];
          for (const value of arr) {
            const normalized = String(value || '').trim();
            if (!normalized) continue;
            const key = normalized.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(normalized);
          }
          return out;
        };

        const movieIds = dedupeList(getList(qs.movie_id));
        const bggIds = dedupeList(getList(qs.bgg_id)).map(id => `bgg_${id}`);
        const personList = dedupeList(getList(qs.person));
        const genreList = dedupeList(getList(qs.genre));
        const keywordList = dedupeList(getList(qs.keywords));
        const languages = dedupeList(getList(qs.language));
        const providers = dedupeList(getList(qs.providers));
        const paymentTypes = getList(qs.payment_types || "stream");
        const providerPopularityFloor = Math.max(0, parseFloat(qs.provider_min_popularity || "50") || 50);
        const limit = fetchLimit;
        // Similarity searches have no natural end, so fetch a fixed window instead of one row past the page.
        const vectorLimit = Math.max(limit, 100);

        // NEW: Type filter (movie, person, genre)
        const typeFilter = qs.type_filter; // Expected values: "movie", "person", "genre"

        // Check if we're searching board games
        const isBoardGameSearch = contentTypes.includes('boardgames') && contentTypes.length === 1;
        const isBookSearch = contentTypes.includes('books') && contentTypes.length === 1;
        const hasProviderFilters = providers.length > 0 && !isBookSearch;

        // Check for "bare genre search" cache hit
        // Conditions: No text query, no specific movie/person/keyword/language/provider filters, but Genres ARE selected.
        const isBareGenre = !isBoardGameSearch && genreList.length > 0 && 
                            (!query || query.length < 2) && 
                            movieIds.length === 0 && 
                            personList.length === 0 && 
                            keywordList.length === 0 && 
                            languages.length === 0 && 
                            providers.length === 0;

        const forceRefresh = qs.refresh === 'true';
        let genreStoreKey = null;
        if (isBareGenre && !isBookSearch) {
          genreStoreKey = `${[...genreList].sort().join('|')}::${[...contentTypes].sort().join('|')}`;
        }

        let genreCacheKey = null;
        if (isBareGenre) {
          genreCacheKey = `genre:${genreList.sort().join('|')}:${contentTypes.sort().join('|')}:${paymentTypes.sort().join('|')}:${page}:${pageSize}`;
            const now = Date.now();
            if (!forceRefresh && genreCache[genreCacheKey] && (now - genreCache[genreCacheKey].timestamp < 3600000)) { // 1 hour TTL
                console.log(`[Cache] Serving genre search from cache: ${genreCacheKey}`);
            return { statusCode: 200, body: JSON.stringify(genreCache[genreCacheKey].data) };
            }
        }

        if (genreStoreKey && !forceRefresh) {
          try {
            const storeDb = getGenreStoreDb();
            let stored = null;
            try {
              stored = storeDb ? await storeDb.collection('genre_search_cache').findOne({ _id: genreStoreKey }) : null;
            } catch (e) {
              if (!isMissingCollection(e)) throw e;
            }
            const fresh = stored && (Date.now() - new Date(stored.updated_at).getTime() < GENRE_STORE_TTL_MS);
            if (fresh && (stored.results.length >= offset + pageSize || stored.complete)) {
              console.log(`[GenreStore] hit ${genreStoreKey}`);
              const response = buildPagedResponse(stored.results, stored.total_results);
              genreCache[genreCacheKey] = { timestamp: Date.now(), data: response };
              return { statusCode: 200, body: JSON.stringify(response) };
            }
          } catch (e) {
            console.warn('[GenreStore] read failed:', e?.message || e);
          }
        }

        // PRIORITY #1: Exact Movie/Show/Boardgame ID Match (from Autocomplete)
        // User request: "If a movie or boardgame is selected, it should be the only result."
        // (movieIds and bggIds already parsed above)
        if (movieIds.length > 0 || bggIds.length > 0) {
             const results = [];
             for(const c of collections) {
                 try {
                     let query;
                     if (c.type === 'boardgame' && bggIds.length > 0) {
                       query = { _id: { $in: bggIds } };
                     } else if ((c.type === 'movie' || c.type === 'tv' || c.type === 'book') && movieIds.length > 0) {
                       query = { _id: { $in: movieIds } };
                     } else {
                       continue;
                     }
                     const docs = await getCollection(c).find(query).toArray();
                     docs.forEach(d => { d.content_type = c.type; results.push(d); });
                 } catch(e){}
             }
             
             // If we found them
             if (results.length > 0) {
                 // Check if showSimilar setting is enabled
                 if (showSimilar && results[0].$vector) {
                     console.log("[Search] showSimilar enabled, finding similar items to selected item");
                     
                     // Get the vector from the first matched movie
                     let sourceVector = results[0].$vector;
                     
                     sourceVector = toVectorArray(sourceVector);
                     
                     if (Array.isArray(sourceVector)) {
                         // Perform vector similarity search across collections
                         let similarResults = [];
                         for (const collInfo of collections) {
                             try {
                                 const collection = db.collection(collInfo.name);
                                 const items = await collection.find(
                                     {},
                                     { sort: { $vector: sourceVector }, limit: vectorLimit, includeSimilarity: true, projection: { $vector: 0 } }
                                 ).toArray();
                                 
                                 items.forEach(item => {
                                     item.content_type = collInfo.type;
                                     similarResults.push(item);
                                 });
                             } catch(e) {
                                 console.error(`Error querying ${collInfo.name} for similar:`, e);
                             }
                         }
                         
                         // Sort by similarity and return top results
                         similarResults.sort((a, b) => (b.$similarity || 0) - (a.$similarity || 0));
                         return { statusCode: 200, body: JSON.stringify(buildPagedResponse(similarResults, similarResults.length)) };
                     }
                 }
                 
                 // Default behavior: return only the exact match
                       return { statusCode: 200, body: JSON.stringify(buildPagedResponse(results, results.length)) }; 
             }
        }
        
        // A person selection with no free text is a direct (non-vector) lookup of everything
        // that person appeared in, so default quality/availability narrowing must not apply.
        const isDirectPersonSearch = !isBoardGameSearch && personList.length > 0 && (!query || query.length < 2);

        const filterConditions = [];
        let availabilityCondition = null;
        let providerFloorCondition = null;
        const getTextVariants = (value) => {
          const base = String(value || '').trim();
          if (!base) return [];

          const titleCase = base
            .toLowerCase()
            .split(/\s+/)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');

          return Array.from(new Set([
            base,
            base.toLowerCase(),
            base.toUpperCase(),
            titleCase
          ]));
        };

        // Board game specific filtering 
        if (isBoardGameSearch) {
            // For board games, genres map to categories
            genreList.forEach(cat => {
            const variants = getTextVariants(cat);
            if (variants.length === 0) return;

            // Primary schema is comma-separated categories strings.
            // Keep only a small indexed fallback set to avoid Data API filter-field limits.
            const categoryConditions = [
              { categories: { $in: variants } },
              { boardgamecategory: { $in: variants } }
            ];
            for (let i = 0; i < 3; i++) {
              categoryConditions.push({ [`category${i}`]: { $in: variants } });
            }
                if (categoryConditions.length > 0) {
                    filterConditions.push({ $or: categoryConditions });
                }
            });
            
            // Keywords map to mechanics for board games
            keywordList.forEach(mech => {
            const variants = getTextVariants(mech);
            if (variants.length === 0) return;

            const mechanicConditions = [
              { mechanics: { $in: variants } },
                { boardgamemechanic: { $in: variants } },
                { designers: { $in: variants } },
                { publishers: { $in: variants } },
                { artists: { $in: variants } }
            ];
            for (let i = 0; i < 3; i++) {
              mechanicConditions.push({ [`mechanic${i}`]: { $in: variants } });
                mechanicConditions.push({ [`designer${i}`]: { $in: variants } });
                mechanicConditions.push({ [`publisher${i}`]: { $in: variants } });
                mechanicConditions.push({ [`artist${i}`]: { $in: variants } });
            }
                if (mechanicConditions.length > 0) {
                    filterConditions.push({ $or: mechanicConditions });
                }
            });
        } else if (isBookSearch) {
            // Books: people are authors; genres and keywords (tags + moods) are string arrays; a keyword also matches a series name.
            personList.forEach(p => filterConditions.push({ authors: p }));
            genreList.forEach(g => filterConditions.push({ genres: g }));
            keywordList.forEach(k => {
              const variants = getTextVariants(k);
              if (variants.length > 0) filterConditions.push({ $or: [{ keywords: { $in: variants } }, { series: { $in: variants } }] });
            });
        } else {
            // Movie/TV filtering (existing logic)
            personList.forEach(p => filterConditions.push({ cast: p }));
            genreList.forEach(g => filterConditions.push({ genres: g }));
          keywordList.forEach(k => {
            const variants = getTextVariants(k);
            if (variants.length === 0) return;

            filterConditions.push({
              $or: [
                { "keywords.name": { $in: variants } }, // keywords as objects: [{name: "..."}]
                { keywords: { $in: variants } }           // keywords as strings: ["..."]
              ]
            });
          });
            

            if (languages.length > 0) filterConditions.push({ original_language: { $in: languages } });

            if (providers.length > 0) {
                providerFloorCondition = { popularity: { $gte: providerPopularityFloor } };
                // Provider-filtered browsing should favor stronger titles.
                // Can be overridden per request with provider_min_popularity.
                filterConditions.push(providerFloorCondition);

                 const providerClauses = providers.map(provider => {
                     let variants = [provider];
                     if (provider === "Disney+") variants.push("Disney Plus");
                     if (provider === "Paramount+") variants.push("Paramount Plus", "Paramount Plus Essential", "Paramount Plus Premium");
                     if (provider === "Apple TV+") variants.push("Apple TV", "Apple TV Plus");
                     if (provider === "Amazon Prime Video") variants.push("Amazon Prime Video with Ads");
                     if (provider === "Peacock") variants.push("Peacock Premium", "Peacock Premium Plus");
                     if (provider === "YouTube") variants.push("YouTube Premium", "YouTube TV");
                     if (provider === "Tubi") variants.push("Tubi TV");
                     
                     const clauses = [];
                     if (paymentTypes.includes('stream')) clauses.push({ "watch_providers.US.stream": { $in: variants } });
                     if (paymentTypes.includes('rent')) clauses.push({ "watch_providers.US.rent": { $in: variants } });
                     if (paymentTypes.includes('buy')) clauses.push({ "watch_providers.US.buy": { $in: variants } });
                     if (clauses.length === 0) clauses.push({ "watch_providers.US.stream": { $in: variants } });
                     
                     return { $or: clauses };
                });
                filterConditions.push({ $or: providerClauses });
            } else {
                 // Bare genre pill searches are a hot path; avoid expensive provider existence checks
                 // unless providers/payment mode was explicitly narrowed by the user.
                 if (!isBareGenre && !isDirectPersonSearch) {
                   const paymentClauses = [];
                   if (paymentTypes.includes('stream')) paymentClauses.push({ "watch_providers.US.stream": { $exists: true } });
                   if (paymentTypes.includes('rent')) paymentClauses.push({ "watch_providers.US.rent": { $exists: true } });
                   if (paymentTypes.includes('buy')) paymentClauses.push({ "watch_providers.US.buy": { $exists: true } });
                   if (paymentClauses.length > 0) {
                   availabilityCondition = { $or: paymentClauses };
                   filterConditions.push(availabilityCondition);
                 }
                 }
            }
        }

        const finalFilter = filterConditions.length > 0 ? { $and: filterConditions } : {};
        // A typed title must find the title even when it has no streaming/rental data (e.g. in theaters),
        // so title lookups skip the availability clause but keep every other filter.
        const titleConditions = filterConditions.filter(c => c !== availabilityCondition);
        const titleFilter = titleConditions.length > 0 ? { $and: titleConditions } : {};
        
        let searchResults;
        let genreStoreRows = null;
        let genreStoreComplete = false;

        // PRIORITY #1.5: Cast/Person Search (direct filter, never vector search)
        // Fetch every match, then sort by popularity and paginate so the page is accurate.
        if (isDirectPersonSearch) {
             const castResults = [];
             for(const c of collections) {
                 if (c.type === 'boardgame') continue; // Board games don't have cast
                 
                 try {
                     const docs = await getCollection(c).find(finalFilter).toArray();
                     docs.forEach(d => { d.content_type = c.type; castResults.push(d); });
                 } catch(e){
                     console.error(`Error searching cast for ${c.name}:`, e);
                 }
             }
             
             castResults.sort((a, b) => (Number(b.popularity) || 0) - (Number(a.popularity) || 0));
             return { statusCode: 200, body: JSON.stringify(buildPagedResponse(castResults, castResults.length)) };
        }

          let totalResults = 0;

        // Keyword chips (e.g. "based on novel or book") are rank-searched by meaning within the tagged set:
        // a plain tag filter sorted by popularity returns only a thin slice of large tags.
        const keywordVector = !query && keywordList.length > 0 && !isBoardGameSearch && !isBookSearch && !hasProviderFilters;
        if (keywordVector) query = keywordList.join(', ');
        // Sentence-like queries ("movies that will make me cry") describe a vibe, not a title.
        const descriptiveQuery = keywordVector || qs.vibe === 'true' || query.trim().split(/\s+/).length >= 4;

        if (query && query.length >= 2) {
             
             // PRIORITY #2: Exact Title Match (Text Search)
             // User request: "Don't do a similar search if you have an exact match."
             // Note: Board games are only searched by _id from autocomplete (PRIORITY #1)
             let exactMatches = [];
             for(const c of (keywordVector ? [] : collections)) {
                 // Skip board games - they're handled by _id search in PRIORITY #1
                 if (c.type === 'boardgame') continue;
                 
                 try {
                     const coll = getCollection(c);
                     let field;
                     if (c.type === 'movie' || c.type === 'book') {
                         field = 'title_lower';
                     } else {
                         field = 'name_lower';
                     }
                     
                     const searchQuery = query.toLowerCase();
                     const exacts = await coll.find({ ...titleFilter, [field]: searchQuery }, { limit: 20 }).toArray();
                     exacts.forEach(e => { e.content_type = c.type; exactMatches.push(e); });
                 } catch(e){
                     console.error(`Error in exact match for ${c.name}:`, e);
                 }
             }
             
             // If we have exact title matches
             if (exactMatches.length > 0) {
                 // Check if showSimilar is enabled
                 if (showSimilar && exactMatches[0].$vector) {
                     console.log("[Search] showSimilar enabled for exact title match, expanding to similar results");
                     
                     // Get vector from first exact match
                     let sourceVector = exactMatches[0].$vector;
                     
                     // Normalize vector format
                     if (!Array.isArray(sourceVector)) {
                         if (sourceVector._vector && Array.isArray(sourceVector._vector)) {
                             sourceVector = sourceVector._vector;
                         } else if (sourceVector.data && Array.isArray(sourceVector.data)) {
                             sourceVector = sourceVector.data;
                         }
                     }
                     
                     if (Array.isArray(sourceVector)) {
                         // Continue to vector search instead of returning exact match only
                         const queryEmbedding = sourceVector;
                         const vectorResults = await queryCollections(db, collections, finalFilter, { sort: { $vector: queryEmbedding }, limit: vectorLimit, includeSimilarity: true }, limit);
                         
                         const merged = [...vectorResults.map(r => ({...r, sortScore: r.$similarity || 0}))];
                         const unique = [];
                         const seen = new Set();
                         merged.sort((a,b) => b.sortScore - a.sortScore);
                         for(const r of merged) {
                           if(!seen.has(r._id)) { seen.add(r._id); unique.push(r); }
                         }
                         searchResults = unique;
                         
                         totalResults = unique.length;
                         return { statusCode: 200, body: JSON.stringify(buildPagedResponse(searchResults, totalResults)) };
                     }
                 }
                 
                 // Default: return ONLY exact matches
                       return { statusCode: 200, body: JSON.stringify(buildPagedResponse(exactMatches, exactMatches.length)) };
             }

             // Title matches (the same lexical lookup autocomplete uses) run alongside the slower
             // embedding + vector search and are ranked ahead of it.
             const titleMatchesPromise = (async () => {
               try {
                 const mediaTypes = new Set(collections.filter(c => c.type === 'movie' || c.type === 'tv').map(c => c.type));
                 if (descriptiveQuery || mediaTypes.size === 0) return [];
                 const ac = await handler({ queryStringParameters: { action: 'autocomplete', query, scope: 'media', limit: '10' } });
                 const hits = (JSON.parse(ac.body).results || []).filter(h => mediaTypes.has(h.type));
                 const rows = await Promise.all(collections.filter(c => mediaTypes.has(c.type)).map(async (c) => {
                   const ids = hits.filter(h => h.type === c.type).map(h => String(h.id));
                   if (ids.length === 0) return [];
                   const idFilter = Object.keys(titleFilter).length > 0 ? { $and: [titleFilter, { _id: { $in: ids } }] } : { _id: { $in: ids } };
                   const docs = await getCollection(c).find(idFilter, { projection: { $vector: 0 } }).toArray();
                   docs.forEach(d => { d.content_type = c.type; });
                   return docs;
                 }));
                 const byKey = new Map(rows.flat().map(d => [`${d.content_type}:${d._id}`, d]));
                 return hits.map(h => byKey.get(`${h.type}:${h.id}`)).filter(Boolean);
               } catch (e) {
                 console.warn('[Search] title match lookup failed:', e?.message || e);
                 return [];
               }
             })();

             const queryEmbedding = await generateEmbedding(query);
             let vectorResults = [];
             // The stored vectors lean on the title text, so a descriptive query surfaces obscure titles that merely
             // echo its words. Prefer reasonably well-known titles first, and fall back to the whole catalogue.
             if (descriptiveQuery && !isBoardGameSearch && !isBookSearch) {
               const popularFilter = Object.keys(finalFilter).length > 0 ? { $and: [finalFilter, { popularity: { $gte: 12 } }] } : { popularity: { $gte: 12 } };
               try {
                 vectorResults = await Promise.race([
                   queryCollections(db, collections, popularFilter, { sort: { $vector: queryEmbedding }, limit: vectorLimit, includeSimilarity: true }, limit),
                   new Promise((resolve) => setTimeout(() => resolve([]), 8000))
                 ]);
               } catch (e) { vectorResults = []; }
             }
             if (vectorResults.length < 20) {
               vectorResults = await queryCollections(db, collections, finalFilter, { sort: { $vector: queryEmbedding }, limit: vectorLimit, includeSimilarity: true }, limit);
             }
             console.log("Did a vector search with embedding for query:", query);
             const titleMatches = await titleMatchesPromise;

             const merged = [...vectorResults.map(r => ({...r, sortScore: r.$similarity || 0}))];
             const unique = [];
             const seen = new Set();
             merged.sort((a,b) => b.sortScore - a.sortScore);
             for (const r of titleMatches) {
               if (!seen.has(r._id)) { seen.add(r._id); unique.push(r); }
             }
             for(const r of merged) {
               if(!seen.has(r._id)) { seen.add(r._id); unique.push(r); }
             }
             searchResults = unique;
             totalResults = unique.length;
        } else {
             // Logic for FILTERED searches (e.g. Genre="Action", Provider="Netflix")
             
             let effectiveFilter = finalFilter;
             let searchOptions = { limit };

             // Provider-filtered queries can time out with server-side sort.
             // Pull a larger unsorted window, then rank in memory for better top results.
             if (hasProviderFilters && !isBoardGameSearch) {
               const providerCandidateLimit = Math.min(Math.max(limit * 8, 200), 3000);
               searchOptions.limit = providerCandidateLimit;
             }

             // Only apply optimizations if we actually have filters
             if (Object.keys(finalFilter).length > 0) {
               // 1. Sort filtered movie/tv results by popularity.
               //    Board games don't have a reliable popularity field here.
               if (!isBoardGameSearch && (isBookSearch || !isBareGenre) && !hasProviderFilters) {
                 searchOptions.sort = { popularity: -1 };
               }
             }
             
             // Astra cannot sort more than 10k matches in memory. A broad book filter (huge genre/tag)
             // is therefore ranked from the popular head of the catalog, which is always under that cap.
             let bookSortFilter = effectiveFilter;
             if (isBookSearch && searchOptions.sort && Object.keys(effectiveFilter).length > 0) {
               const matched = await countCollections(collections, effectiveFilter, 1000);
               if (matched === 0) {
                 bookSortFilter = { $and: [effectiveFilter, { popularity: { $gte: 1000 } }] };
               }
             }

             // The total is independent of the page query, so run both at once.
             const totalPromise = hasProviderFilters ? null : countCollections(collections, effectiveFilter, 10000);
             // Sorting a genre match server-side takes ~2s and skipping the sort returns arbitrary titles.
             // A popularity floor is a cheap range filter that still reaches the real top; rank in memory.
             searchResults = null;
             if (isBareGenre && !isBookSearch) {
               // Astra range queries are erratic (the same shape takes 150ms or 12s), so every floor is
               // tried at once and the most selective one that returns enough rows wins; slow tiers time out.
               const FLOORS = [100, 50, 30, 15, 8];
               const TIER_TIMEOUT_MS = 3000;
               const perCollection = await Promise.all(collections.map(async (c) => {
                 const tiers = FLOORS.map((floor) => Promise.race([
                   queryCollections(db, [c], { $and: [effectiveFilter, { popularity: { $gte: floor } }] }, { limit: Math.max(limit * 2, 100) }, limit),
                   new Promise((resolve) => setTimeout(() => resolve(null), TIER_TIMEOUT_MS))
                 ]));
                 for (const tier of tiers) {
                   const rows = await tier;
                   if (rows && rows.length >= limit) return rows;
                 }
                 return null;
               }));
               if (perCollection.every(Boolean)) searchResults = perCollection.flat();
             }
             const usedFullQuery = !searchResults;
             if (!searchResults) searchResults = await queryCollections(db, collections, bookSortFilter, searchOptions, limit);

             // The default popularity floor hides most of a niche provider's catalogue; relax it when it leaves few rows.
             if (hasProviderFilters && providerFloorCondition && !qs.provider_min_popularity && searchResults.length < 60) {
               const relaxedFilter = { $and: filterConditions.map(c => c === providerFloorCondition ? { popularity: { $gte: 1 } } : c) };
               const relaxed = await queryCollections(db, collections, relaxedFilter, searchOptions, limit);
               if (relaxed.length > searchResults.length) searchResults = relaxed;
             }

             if (isBookSearch && searchResults.length === 0 && searchOptions.sort && Object.keys(effectiveFilter).length > 0) {
               const { sort, ...unsortedOptions } = searchOptions;
               searchResults = await queryCollections(db, collections, effectiveFilter, unsortedOptions, limit);
             }

             // Sort appropriately
             if (isBoardGameSearch) {
                 searchResults.sort((b, a) => (b.boardgamerank || 0) - (a.boardgamerank || 0));
             } else {
               searchResults.sort((a, b) => {
                 const popDelta = (Number(b.popularity) || 0) - (Number(a.popularity) || 0);
                 if (popDelta !== 0) return popDelta;
                 return (Number(b.vote_average) || 0) - (Number(a.vote_average) || 0);
               });
             }
             
               // Keep enough rows for requested page; paging applied below
               if (genreStoreKey) {
                 genreStoreRows = searchResults.slice(0, GENRE_STORE_WINDOW);
                 genreStoreComplete = usedFullQuery && searchResults.length < limit;
               }
               // Provider searches rank a whole candidate window in memory, so keep all of it for paging.
               if (!hasProviderFilters) searchResults = searchResults.slice(0, limit);

                 if (hasProviderFilters) {
                   // Provider filters are expensive to count exactly and can time out.
                   // Use current window size for stable UX; full cardinality should be indexed later.
                   totalResults = searchResults.length;
                 } else {
                   totalResults = await totalPromise;
                 }
        }

        // Boardgame guardrail: Data API $in on mixed string/array schemas can over-match.
        // Apply strict in-memory validation so selected category/keyword pills are always honored.
        if (isBoardGameSearch && (genreList.length > 0 || keywordList.length > 0)) {
          const normalize = (s) => String(s || '').trim().toLowerCase();

          const splitCsv = (value) => {
            if (!value) return [];
            if (Array.isArray(value)) return value.map(v => String(v));
            return String(value)
              .split(',')
              .map(v => v.trim())
              .filter(Boolean);
          };

          const getCategoryValues = (item) => {
            const out = [];
            out.push(...splitCsv(item.categories));
            out.push(...splitCsv(item.boardgamecategory));
            for (let i = 0; i < 10; i++) {
              if (item[`category${i}`]) out.push(String(item[`category${i}`]));
            }
            return out;
          };

          const getMechanicValues = (item) => {
            const out = [];
            out.push(...splitCsv(item.mechanics));
            out.push(...splitCsv(item.boardgamemechanic));
            out.push(...splitCsv(item.designers));
            out.push(...splitCsv(item.publishers));
            out.push(...splitCsv(item.artists));
            for (let i = 0; i < 10; i++) {
              if (item[`mechanic${i}`]) out.push(String(item[`mechanic${i}`]));
              if (item[`designer${i}`]) out.push(String(item[`designer${i}`]));
              if (item[`publisher${i}`]) out.push(String(item[`publisher${i}`]));
              if (item[`artist${i}`]) out.push(String(item[`artist${i}`]));
            }
            return out;
          };

          searchResults = searchResults.filter(item => {
            const categorySet = new Set(getCategoryValues(item).map(normalize));
            const mechanicSet = new Set(getMechanicValues(item).map(normalize));

            const categoriesMatch = genreList.every(g => categorySet.has(normalize(g)));
            const mechanicsMatch = keywordList.every(k => mechanicSet.has(normalize(k)));

            return categoriesMatch && mechanicsMatch;
          });

          // If exact-match DB filtering under-returns due CSV schemas, augment
          // from a small top-ranked candidate pool and re-apply strict matching.
          const minNeeded = offset + pageSize + 1;
          if (searchResults.length < minNeeded) {
            try {
              const boardgameCollection = collections.find(c => c.type === 'boardgame');
              if (boardgameCollection) {
                const candidatePool = await queryCollections(
                  db,
                  [boardgameCollection],
                  { boardgamerank: { $lte: 750 } },
                  { limit: 900 },
                  900
                );

                const strictMatches = candidatePool.filter(item => {
                  const categorySet = new Set(getCategoryValues(item).map(normalize));
                  const mechanicSet = new Set(getMechanicValues(item).map(normalize));

                  const categoriesMatch = genreList.every(g => categorySet.has(normalize(g)));
                  const mechanicsMatch = keywordList.every(k => mechanicSet.has(normalize(k)));

                  return categoriesMatch && mechanicsMatch;
                });

                const merged = [];
                const seen = new Set();
                for (const item of [...searchResults, ...strictMatches]) {
                  const key = item?._id || item?.bggid || item?.id;
                  if (!key || seen.has(key)) continue;
                  seen.add(key);
                  merged.push(item);
                }

                merged.sort((a, b) => (Number(a.boardgamerank) || Number.MAX_SAFE_INTEGER) - (Number(b.boardgamerank) || Number.MAX_SAFE_INTEGER));
                searchResults = merged;
              }
            } catch (e) {
              console.warn('[Boardgame filter] Candidate augmentation failed:', e?.message || e);
            }
          }

          // Boardgame taxonomy matching is finalized in memory,
          // so this is the correct total for pagination metadata.
          totalResults = searchResults.length;
        }
        
        if (totalResults === 0) {
          totalResults = searchResults.length;
        }

        const resultsResponse = buildPagedResponse(searchResults, totalResults);

        // Cache if this was a bare genre search (never cache empty results —
        // they may be the product of a hibernated database).
        if (genreCacheKey && Array.isArray(resultsResponse.results) && resultsResponse.results.length > 0) {
             genreCache[genreCacheKey] = {
                 timestamp: Date.now(),
                 data: resultsResponse
             };
             console.log(`[Cache] Updated genre cache for key: ${genreCacheKey}`);
        }

        if (genreStoreKey && genreStoreRows && genreStoreRows.length > 0) {
          try {
            const storeDb = getGenreStoreDb();
            if (storeDb) {
              const record = {
                _id: genreStoreKey,
                genres: genreList,
                content_types: contentTypes,
                results: genreStoreRows,
                complete: genreStoreComplete,
                total_results: totalResults,
                updated_at: new Date().toISOString()
              };
              const save = () => storeDb.collection('genre_search_cache').findOneAndReplace({ _id: genreStoreKey }, record, { upsert: true });
              try {
                await save();
              } catch (e) {
                if (!isMissingCollection(e)) throw e;
                // The stored rows are never filtered on; leaving them unindexed avoids Astra's 5000 indexed-property cap.
                await storeDb.createCollection('genre_search_cache', { indexing: { deny: ['results'] } });
                await save();
              }
              console.log(`[GenreStore] saved ${genreStoreKey}`);
            }
          } catch (e) {
            console.warn('[GenreStore] write failed:', e?.message || e);
          }
        }

        return { statusCode: 200, body: JSON.stringify(resultsResponse) };
      }

      case "details": {
         const itemId = qs.id;
         const itemType = qs.type; // 'boardgame', 'movie', or 'tv'
         if(!itemId) return { statusCode: 400, body: JSON.stringify({ error: "Missing item ID" }) };
         
         const lookupCollections = [
           { name: 'movies2026', type: 'movie' }, 
           { name: 'tvshows2026', type: 'tv' },
           { name: 'bgg_board_games', type: 'boardgame', keyspace: 'boardgames' }
         ];
         
         // If type is specified, look in that collection first
         if (itemType === 'boardgame') {
             try {
                const collection = getCollection({ name: 'bgg_board_games', type: 'boardgame', keyspace: 'boardgames' });
                // Board games use bggid - try both number and string formats
                const numericId = parseInt(itemId, 10);
                console.log(`[Details] Looking up boardgame with bggid: ${numericId} (type: ${typeof numericId})`);
                
                let item = await collection.findOne({ bggid: numericId });
                if (!item) {
                    // Try as string
                    console.log(`[Details] Not found as number, trying as string: "${itemId}"`);
                    item = await collection.findOne({ bggid: itemId.toString() });
                }
                if (!item) {
                    // Try with _id
                    console.log(`[Details] Not found by bggid, trying _id: "${itemId}"`);
                    item = await collection.findOne({ _id: itemId.toString() });
                }
                
                if(item) {
                    console.log(`[Details] Found boardgame:`, item.name0 || item.name);
                    item.content_type = 'boardgame';
                    return { statusCode: 200, body: JSON.stringify({ results: [ { ...item, id: item.bggid || item._id } ] }) };
                }
                console.log(`[Details] Board game not found for id: ${itemId}`);
             } catch (e) {
                 console.warn(`Error finding boardgame ${itemId}:`, e);
             }
             return { statusCode: 404, body: JSON.stringify({ error: "Board game not found" }) };
         }
         
         if (itemType === 'book') {
             try {
                const item = await getCollection({ name: 'books2026', type: 'book' }).findOne({ _id: itemId.toString() });
                if (item) {
                    item.content_type = 'book';
                    return { statusCode: 200, body: JSON.stringify({ results: [ { ...item, id: item._id } ] }) };
                }
             } catch (e) {
                 console.warn(`Error finding book ${itemId}:`, e);
             }
             return { statusCode: 404, body: JSON.stringify({ error: "Book not found" }) };
         }

         // If type is tvshow, prioritize tvshows collection
         if (itemType === 'tvshow' || itemType === 'tv') {
             try {
                const collection = getCollection({ name: 'tvshows2026', type: 'tv' });
                console.log(`[Details] Looking up TV show with _id: ${itemId}`);
                const item = await collection.findOne({ _id: itemId });
                if(item) {
                    console.log(`[Details] Found TV show:`, item.name);
                    item.content_type = 'tvshow';
                    return { statusCode: 200, body: JSON.stringify({ results: [ { ...item, id: item._id } ] }) };
                }
                console.log(`[Details] TV show not found for id: ${itemId}`);
             } catch (e) {
                 console.warn(`Error finding TV show ${itemId}:`, e);
             }
         }
         
         for(const c of lookupCollections) {
             try {
                const collection = getCollection(c);
                const item = await collection.findOne({ _id: itemId });
                if(item) {
                    item.content_type = c.type;
                    // Always return as { results: [item] } for frontend consistency
                    return { statusCode: 200, body: JSON.stringify({ results: [ { ...item, id: item._id } ] }) };
                }
             } catch (e) {
                 console.warn(`Error finding item ${itemId} in ${c.name}:`, e);
             }
         }
         return { statusCode: 404, body: JSON.stringify({ error: "Not found" }) };
      }

      case "discover": {
        const discoverStartTime = Date.now();
        const page = Math.max(1, parseInt(qs.page, 10) || 1);
        const pageSize = Math.min(50, Math.max(1, parseInt(qs.page_size || qs.limit, 10) || 20));
        const offset = (page - 1) * pageSize;
        const fetchLimit = Math.min(offset + pageSize + 1, 10000);

        const cacheKey = `discover:${contentTypes.sort().join(',')}:${page}:${pageSize}`;
        const now = Date.now();
        const TTL = 60 * 60 * 1000; // 1 hour
        if (discoverCache[cacheKey] && (now - discoverCache[cacheKey].timestamp < TTL)) {
            console.log(`[Cache] Serving discover results from cache for key: ${cacheKey}`);
            return { statusCode: 200, body: JSON.stringify(discoverCache[cacheKey].data) };
        }

        const minPopularity = 25;

        const allResults = [];
        let totalResults = 0;
        let estimatedTotalResults = 0;
        let collectionErrors = 0;
        let lastCollectionError = null;

        console.log(`[Discover] Starting query for ${collections.length} collections:`, collections.map(c => c.name));
        console.log(`[Discover] Parameters - page: ${page}, pageSize: ${pageSize}, fetchLimit: ${fetchLimit}, minPopularity: ${minPopularity}`);

        for (const collInfo of collections) {
          const startTime = Date.now();
          try {
            const collection = getCollection(collInfo);
            let results;
            estimatedTotalResults += await estimatedCollectionDocuments(collection);

            console.log(`[Discover] Starting ${collInfo.name} (type: ${collInfo.type}) at ${new Date().toISOString()}`);

            if (collInfo.type === 'boardgame') {
              // Boardgame discover: take Top 100 by boardgamerank and sort ascending.
              const boardgameFilter = {
                boardgamerank: { $lte: 100 }
              };
              const boardgameFetchLimit = 100;
              console.log(`[Discover] ${collInfo.name} - Query:`, boardgameFilter, `limit: ${boardgameFetchLimit} (Top 100 by rank)`);
              results = await collection.find(boardgameFilter, { limit: boardgameFetchLimit }).toArray();
              console.log(`[Discover] ${collInfo.name} - Query completed in ${Date.now() - startTime}ms, returned ${results.length} results`);

              // Ensure each result has bggid as id
              results = results.map(r => ({ ...r, id: r.bggid || r._id }));

              // Sort in memory by boardgamerank ascending (#1 first)
              results.sort((a, b) => (Number(a.boardgamerank) || Number.MAX_SAFE_INTEGER) - (Number(b.boardgamerank) || Number.MAX_SAFE_INTEGER));
            } else if (collInfo.type === 'book') {
              // Astra's in-memory sort caps at 10k matched docs, so only the popular head is browsable here.
              results = await collection.find({ popularity: { $gte: 400 } }, { sort: { popularity: -1 }, limit: fetchLimit, projection: { $vector: 0 } }).toArray();
            } else if (collInfo.type === 'tv') {
              // TV shows: Query without sort to avoid timeout (no index on popularity), then sort in memory
              const tvFilter = {
                popularity: { $gte: minPopularity }
              };
              const tvFetchLimit = Math.min(fetchLimit * 4, 10000);
              console.log(`[Discover] ${collInfo.name} - Query:`, tvFilter, `limit: ${tvFetchLimit} (no sort - will sort in memory)`);
              const queryStartTime = Date.now();
              results = await collection.find(tvFilter, { limit: tvFetchLimit }).toArray();
              const queryDuration = Date.now() - queryStartTime;
              console.log(`[Discover] ${collInfo.name} - Query completed in ${queryDuration}ms, returned ${results.length} results`);

              // Sort in memory by popularity descending
              results.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));

              if (queryDuration > 5000) {
                console.warn(`[Discover] ${collInfo.name} - SLOW QUERY WARNING: took ${queryDuration}ms`);
              }
            } else {
              // Movies: Use sort in query (has proper index on popularity)
              const movieFilter = {
                popularity: { $gte: minPopularity }
              };
              const movieFetchLimit = Math.min(fetchLimit * 2, 10000);
              console.log(`[Discover] ${collInfo.name} - Query:`, movieFilter, `sort: { popularity: -1 }, limit: ${movieFetchLimit}`);
              const queryStartTime = Date.now();
              results = await collection.find(movieFilter, { sort: { popularity: -1 }, limit: movieFetchLimit }).toArray();
              const queryDuration = Date.now() - queryStartTime;
              console.log(`[Discover] ${collInfo.name} - Query completed in ${queryDuration}ms, returned ${results.length} results`);

              if (queryDuration > 5000) {
                console.warn(`[Discover] ${collInfo.name} - SLOW QUERY WARNING: took ${queryDuration}ms`);
              }
            }
            
            results.forEach(item => {
              item.content_type = collInfo.type;
              allResults.push(item);
            });

            const totalTime = Date.now() - startTime;
            console.log(`[Discover] ${collInfo.name} - Total processing time: ${totalTime}ms`);
          } catch (e) {
            const totalTime = Date.now() - startTime;
            collectionErrors += 1;
            lastCollectionError = e;
            console.error(`[Discover] ${collInfo.name} - ERROR after ${totalTime}ms:`, e);
            console.error(`[Discover] ${collInfo.name} - Error message:`, e.message);
            console.error(`[Discover] ${collInfo.name} - Error stack:`, e.stack);
          }
        }

        // Every collection failed and we have nothing to show: surface the outage
        // instead of returning (and caching) a bogus empty page.
        if (allResults.length === 0 && collectionErrors > 0) {
          console.error('[Discover] All collections failed; returning database_unavailable');
          if (isDbUnavailableError(lastCollectionError)) return dbUnavailableResponse();
          return { statusCode: 500, body: JSON.stringify({ error: lastCollectionError?.message || 'Discover failed' }) };
        }

        console.log(`[Discover] All collections queried. Total results before sorting: ${allResults.length}`);
        
        // Keep boardgame-only discover ordering as-is (already sorted by usersrated).
        // For mixed/movie/tv responses, keep global score sort.
        const isBoardgameOnlyDiscover = collections.length === 1 && collections[0].type === 'boardgame';
        if (!isBoardgameOnlyDiscover) {
          allResults.sort((a, b) => {
            const aScore = a.popularity || a.average || 0;
            const bScore = b.popularity || b.average || 0;
            return bScore - aScore;
          });
        }
        
        const start = offset;
        const end = offset + pageSize;
        // Exact countDocuments calls are too expensive for broad discover filters.
        // Use estimated collection totals for stable, scalable paging metadata.
        if (isBoardgameOnlyDiscover) {
          totalResults = allResults.length;
          estimatedTotalResults = allResults.length;
        } else {
          totalResults = estimatedTotalResults || allResults.length;
        }
        const totalPages = Math.max(1, Math.ceil(totalResults / pageSize));
        const hasMore = page < totalPages;

        const responseData = {
          results: allResults.slice(start, end).map(r => ({...r, id: r.bggid || r._id})),
          page,
          page_size: pageSize,
          total_results: totalResults,
          estimated_total_results: estimatedTotalResults,
          total_pages: totalPages,
          has_more: hasMore
        };

        // Only cache pages that actually have content.
        if (responseData.results.length > 0) {
          discoverCache[cacheKey] = {
              timestamp: now,
              data: responseData
          };
        }

        const totalDiscoverTime = Date.now() - discoverStartTime;
        console.log(`[Discover] COMPLETE - Total time: ${totalDiscoverTime}ms, Returned ${responseData.results.length} results`);
        console.log(`[Cache] Updated discover cache for key: ${cacheKey}`);

        return { statusCode: 200, body: JSON.stringify(responseData) };
      }

      case "get": {
        const movieId = qs.id;
        if (!movieId) return { statusCode: 400, body: JSON.stringify({ error: "Missing movie ID" }) };
        const movie = await moviesCollection.findOne({ _id: movieId });
        return { statusCode: 200, body: JSON.stringify(movie) };
      }

      case "suggestions": {
        const query = qs.query || "";
        const type = qs.type; 
        let results = [];
        if (!type || type === "person") {
          const people = await moviesCollection.find({ "cast": { $eq: query } }, { limit: 6, projection: { "cast": 1 } });
          const uniquePeople = new Set();
          people.data.forEach(movie => { movie.cast?.forEach(person => { if (person.name === query) uniquePeople.add(JSON.stringify({ type: "person", id: person.id, name: person.name })); }); });
          results.push(...Array.from(uniquePeople).map(p => JSON.parse(p)).slice(0, 6));
        }
        if (!type || type === "genre") {
          const genres = await moviesCollection.find({ "genres": { $eq: query } }, { limit: 6, projection: { "genres": 1 } });
          const uniqueGenres = new Set();
          genres.data.forEach(movie => { movie.genres?.forEach(genre => { if (genre.name === query) uniqueGenres.add(JSON.stringify({ type: "genre", id: genre.id, name: genre.name })); }); });
          results.push(...Array.from(uniqueGenres).map(g => JSON.parse(g)).slice(0, 6));
        }
        if (!type || type === "keyword") {
          const keywords = await moviesCollection.find({ "keywords.name": { $eq: query } }, { limit: 6, projection: { "keywords": 1 } });
          const uniqueKeywords = new Set();
          keywords.data.forEach(movie => { movie.keywords?.forEach(keyword => { if (keyword.name === query) uniqueKeywords.add(JSON.stringify({ type: "keyword", id: keyword.id, name: keyword.name })); }); });
          results.push(...Array.from(uniqueKeywords).map(k => JSON.parse(k)).slice(0, 6));
        }
        return { statusCode: 200, body: JSON.stringify({ results }) };
      }

      case "popular": {
        const limit = 20;
        const allResults = [];
        for (const collInfo of collections) {
          try {
            const collection = db.collection(collInfo.name);
            const results = await collection.find({ popularity: { $gte: 75 } }, { sort: { popularity: -1 }, limit: limit * 2 }).toArray();
            results.forEach(item => { item.content_type = collInfo.type; allResults.push(item); });
          } catch (e) {}
        }
        allResults.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
        const results = allResults.slice(0, limit);
        const mappedResults = results.map(movie => ({ ...movie, id: movie._id }));
        return { statusCode: 200, body: JSON.stringify({ results: mappedResults, total_pages: 1, page: 1, total_results: results.length }) };
      }

      case "genre": {
        const genre = qs.genre;
        if (!genre) return { statusCode: 400, body: JSON.stringify({ error: "Missing genre" }) };
        const results = await moviesCollection.find({ "genres": { $in: [genre]} }, { limit: 20 }).toArray();
        const mappedResults = results.map(movie => ({ ...movie, id: movie._id }));
        return { statusCode: 200, body: JSON.stringify({ results: mappedResults }) };
      }

      case "person": {
        const name = qs.name;
        if (!name) return { statusCode: 400, body: JSON.stringify({ error: "Missing name" }) };
        const results = await moviesCollection.find({ "cast": { $in: [name] } }, { limit: 20 }).toArray();
        const mappedResults = results.map(movie => ({ ...movie, id: movie._id }));
        return { statusCode: 200, body: JSON.stringify({ results: mappedResults }) };
      }

      case "autocomplete": {
          const query = normalizeAutocompleteQuery(qs.query || "");
          const limit = Math.max(1, Math.min(25, parseInt(qs.limit, 10) || 10));
          if (query.length < AUTOCOMPLETE_MIN_QUERY_LEN) return { statusCode: 200, body: JSON.stringify({ results: [] }) };

          const requestedScope = String(qs.scope || 'media').toLowerCase();
          const { storageScopes, allowedTypes } = getAutocompleteTypeScope(requestedScope);
          const primaryScope = storageScopes[0] || 'media';
          const queryVariants = [query];
          const articleStrippedQuery = query.replace(/^(the|a|an)\s+/, '');
          if (articleStrippedQuery && articleStrippedQuery !== query) {
            queryVariants.push(articleStrippedQuery);
          }
          if (!/^(the|a|an)\s+/i.test(query)) {
            queryVariants.push(`the ${query}`);
          }
          const cacheKey = getAutocompleteCacheKey({ scope: requestedScope || primaryScope, query, limit });

          const cachedPayload = getCachedAutocomplete(cacheKey);
          if (cachedPayload) {
            return { statusCode: 200, body: JSON.stringify(cachedPayload) };
          }

          // Many titles share a name (e.g. the numerous "Pride and Prejudice"
          // adaptations); attach a year to movie/tv rows so the UI can tell them apart.
          const enrichYears = async (results) => {
            const movieIds = [];
            const tvIds = [];
            for (const r of results) {
              if (r == null || r.id == null || r.id === '') continue;
              const t = String(r.type || '');
              if (t === 'movie') movieIds.push(r.id);
              else if (t === 'tv' || t === 'tvshow') tvIds.push(r.id);
            }
            if (movieIds.length === 0 && tvIds.length === 0) return results;
            const years = new Map();
            const collectYears = async (collectionName, dateField, ids) => {
              if (ids.length === 0) return;
              const key = [...new Set(ids.flatMap((v) => Number.isFinite(Number(v)) && String(v).trim() !== '' ? [String(v), Number(v)] : [String(v)]))];
              try {
                const docs = await db.collection(collectionName)
                  .find({ _id: { $in: key } }, { projection: { [dateField]: 1 }, limit: key.length })
                  .toArray();
                for (const d of docs) {
                  const date = String(d[dateField] || '');
                  if (date.length >= 4) years.set(String(d._id), date.slice(0, 4));
                }
              } catch (e) {
                console.warn(`[autocomplete] year enrichment failed for ${collectionName}:`, e?.message || e);
              }
            };
            await Promise.all([
              collectYears('movies2026', 'release_date', movieIds),
              collectYears('tvshows2026', 'first_air_date', tvIds),
            ]);
            for (const r of results) {
              const year = years.get(String(r.id));
              if (year) r.year = year;
            }
            return results;
          };

          const returnAutocomplete = async (payload) => {
            payload.results = await enrichYears(payload.results || []);
            setCachedAutocomplete(cacheKey, payload);
            return { statusCode: 200, body: JSON.stringify(payload) };
          };

          // Shared rank/shape helper used by the bucket paths below.
          const rankAndDedupe = (rows, queryCandidate) => {
            const starts = [];
            const contains = [];
            for (const row of rows) {
              if (!row) continue;
              if (allowedTypes && !allowedTypes.has(String(row.type || '').toLowerCase())) continue;
              const searchName = String(row.searchName || row.name || row.title || '').toLowerCase();
              if (!searchName) continue;
              const flags = getAutocompleteLexicalFlags(searchName, queryCandidate);
              if (flags.starts) starts.push(row);
              else if (flags.tokenPrefix || flags.contains) contains.push(row);
            }
            const byScore = (a, b) => {
              const scoreDelta = Number(b.score || 0) - Number(a.score || 0);
              if (scoreDelta !== 0) return scoreDelta;
              const popDelta = Number(b.popularity || 0) - Number(a.popularity || 0);
              if (popDelta !== 0) return popDelta;
              return Number(a.boardgamerank || Number.MAX_SAFE_INTEGER) - Number(b.boardgamerank || Number.MAX_SAFE_INTEGER);
            };
            starts.sort(byScore);
            contains.sort(byScore);
            const dedup = new Set();
            const results = [];
            for (const row of [...starts, ...contains]) {
              const key = `${row.type}:${String(row.id || '')}:${String(row.name || '').toLowerCase()}`;
              if (dedup.has(key)) continue;
              dedup.add(key);
              results.push({
                type: row.type,
                id: row.id,
                name: row.name,
                title: row.name,
                score: row.score,
                popularity: row.popularity,
                boardgamerank: row.boardgamerank
              });
              if (results.length >= limit) break;
            }
            return results;
          };

          // PRIORITY #1: precomputed prefix buckets — hash-style point reads by _id.
          // Buckets only exist for common 3-5 char prefixes; a miss means the
          // entries lookup below will be selective and therefore fast anyway.
          const BUCKET_MAX_PREFIX_LEN = 5;
          const bucketScopes = requestedScope === 'all'
            ? ['media', 'boardgames']
            : storageScopes.filter((s) => s !== 'all');
          let bucketPartialRows = [];
          try {
            const bucketIds = new Set();
            for (const queryCandidate of queryVariants) {
              const p = queryCandidate.slice(0, BUCKET_MAX_PREFIX_LEN).trim();
              if (p.length >= AUTOCOMPLETE_MIN_QUERY_LEN) {
                for (const s of bucketScopes) bucketIds.add(`${s}:${p}`);
              }
            }
            if (bucketIds.size > 0) {
              const buckets = await Promise.all(
                Array.from(bucketIds).map((id) => autocompleteBucketsCollection.findOne({ _id: id }))
              );
              const bucketRows = buckets
                .filter((b) => b && Array.isArray(b.items))
                .flatMap((b) => b.items);

              if (bucketRows.length > 0) {
                // Variants are ordered by precision: the first one that matches wins.
                let best = [];
                let matchedVariantIndex = -1;
                for (let vi = 0; vi < queryVariants.length; vi += 1) {
                  const results = rankAndDedupe(bucketRows, queryVariants[vi]);
                  if (results.length > 0) {
                    best = results;
                    matchedVariantIndex = vi;
                    break;
                  }
                }
                // Only the literal query is authoritative; looser variant matches
                // are kept as partials and merged with the entries lookup below.
                if (matchedVariantIndex === 0
                    && (best.length >= limit || query.length <= BUCKET_MAX_PREFIX_LEN)) {
                  return returnAutocomplete({ results: best, source: 'astra-buckets' });
                }
                bucketPartialRows = bucketRows;
              }
            }
          } catch (e) {
            console.warn('[autocomplete] bucket lookup failed; trying entries:', e?.message || e);
          }

          // PRIORITY #2: dedicated autocomplete entries collection. Selective
          // prefixes are fast; common prefixes were already served by buckets.
          try {
            const scopeFilter = requestedScope === 'all'
              ? { $in: ['all', 'media', 'boardgames'] }
              : { $in: Array.from(new Set([...storageScopes, 'all'])) };

            let entryRows;
            // Entries are too numerous to scan; match on precomputed name prefixes.
            const firstToken = query.split(' ')[0];
            const lookup = async (key) => {
              const filter = { scope: scopeFilter, prefixes: key };
              const projection = { $vector: 0, prefixes: 0 };
              try {
                return await autocompleteEntriesCollection.find(filter, { limit: 1000, sort: { score: -1 }, projection }).toArray();
              } catch (_) {
                // Very common prefixes exceed Astra's 10k in-memory sort cap; fall back to unsorted rows.
                return autocompleteEntriesCollection.find(filter, { limit: 1000, projection }).toArray();
              }
            };
            // Precise name-start lookup first, plus the and-stripped variant so
            // "pride and prejudice" also reaches rows stored as "pride prejudice"
            // (from "Pride & Prejudice"). Only fall back to a single-token
            // lookup when both find nothing, and use the longest token: short
            // leading words like "the" match too many rows to scan.
            const nameKey = query.slice(0, 16).trim();
            const nameKeys = [nameKey];
            const queryNoAnd = stripAutocompleteAnd(query);
            if (queryNoAnd && queryNoAnd !== query) nameKeys.push(queryNoAnd.slice(0, 16).trim());
            entryRows = [];
            for (const key of nameKeys) {
              entryRows = entryRows.concat(await lookup(key));
            }
            if (entryRows.length === 0) {
              const tokens = query.split(' ').filter((t) => t.length >= 4);
              tokens.sort((a, b) => b.length - a.length);
              const tokenKey = (tokens[0] || firstToken).slice(0, 8);
              if (tokenKey && tokenKey !== nameKey) {
                entryRows = await lookup(tokenKey);
              }
            }
            // Fold in any partial bucket hits so popular matches rank alongside.
            if (bucketPartialRows.length > 0) {
              entryRows = bucketPartialRows.concat(entryRows);
            }

            if (entryRows.length > 0) {
              const starts = [];
              const contains = [];

              for (const row of entryRows) {
                if (allowedTypes && !allowedTypes.has(String(row.type || '').toLowerCase())) continue;
                const searchName = String(row.searchName || row.name || row.title || '').toLowerCase();
                if (!searchName) continue;
                const flags = getAutocompleteLexicalFlags(searchName, query);
                if (flags.starts) starts.push(row);
                else if (flags.tokenPrefix || flags.contains) contains.push(row);
              }

              const rankedRows = [...starts, ...contains].sort((a, b) => {
                const scoreDelta = Number(b.score || 0) - Number(a.score || 0);
                if (scoreDelta !== 0) return scoreDelta;

                const popDelta = Number(b.popularity || 0) - Number(a.popularity || 0);
                if (popDelta !== 0) return popDelta;

                const rankA = Number(a.boardgamerank || Number.MAX_SAFE_INTEGER);
                const rankB = Number(b.boardgamerank || Number.MAX_SAFE_INTEGER);
                return rankA - rankB;
              });

              const dedup = new Set();
              const results = [];
              for (const row of rankedRows) {
                const key = `${row.type}:${String(row.id || '')}:${String(row.name || '').toLowerCase()}`;
                if (dedup.has(key)) continue;
                dedup.add(key);
                results.push({
                  type: row.type,
                  id: row.id,
                  name: row.name,
                  title: row.name,
                  score: row.score,
                  popularity: row.popularity,
                  boardgamerank: row.boardgamerank
                });
                if (results.length >= limit) break;
              }

              if (results.length > 0) {
                return returnAutocomplete({ results, source: 'astra-entries' });
              }
            }
          } catch (e) {
            console.warn('[autocomplete] entries lookup failed:', e?.message || e);
          }

          // Entries found nothing: fall back to whatever the buckets matched.
          if (bucketPartialRows.length > 0) {
            for (const queryCandidate of queryVariants) {
              const results = rankAndDedupe(bucketPartialRows, queryCandidate);
              if (results.length > 0) {
                return returnAutocomplete({ results, source: 'astra-buckets' });
              }
            }
          }

          // Optional semantic fallback (disabled by default for pure lexical autocomplete).
          if (qs.semantic !== 'true') {
            return returnAutocomplete({ results: [], source: 'astra-prefix-empty' });
          }

          // Astra live fallback: vector search + lexical rerank.
          const liveMatches = [];
          const liveSeen = new Set();
          const rawQuery = String(qs.query || '').trim();
          const queryLower = query;

          const pushLive = (type, row, opts = {}) => {
            const name = row?.name || row?.title || row?.name0;
            const id = row?.id || row?._id || row?.bggid;
            if (!name) return;

            const nameLower = String(name).toLowerCase();
            const key = `${type}:${String(id || '').toLowerCase()}:${nameLower}`;
            if (liveSeen.has(key)) return;
            liveSeen.add(key);

            const starts = nameLower.startsWith(queryLower);
            const contains = nameLower.includes(queryLower);

            const queryTokens = queryLower.split(' ').filter(Boolean);
            const nameTokens = nameLower.split(' ').filter(Boolean);
            const allTokensPresent = queryTokens.length > 0 && queryTokens.every((token) => nameLower.includes(token));
            const tokensPrefixAligned = queryTokens.length > 0
              && queryTokens.every((token, idx) => String(nameTokens[idx] || '').startsWith(token));

            const lexicalBoost = starts
              ? 2.2
              : tokensPrefixAligned
                ? 1.6
                : contains
                  ? 0.45
                  : allTokensPresent
                    ? 0.25
                    : 0;
            const similarity = Number(opts.similarity || 0);
            const popularityBoost = Number(opts.popularity || 0) / 1000;
            const rankBoost = Number(opts.boardgamerank || 0) > 0 ? (1 / Math.max(1, Number(opts.boardgamerank))) : 0;
            const combinedScore = similarity + lexicalBoost + popularityBoost + rankBoost;

            liveMatches.push({
              type,
              id,
              name,
              title: name,
              score: combinedScore,
              popularity: opts.popularity,
              boardgamerank: opts.boardgamerank
            });
          };

          try {
            const embedding = await generateEmbedding(rawQuery || queryLower);

            if (['media', 'movies', 'movie', 'tvshows', 'tvshow', 'tv', 'all'].includes(requestedScope)) {
              const mediaLiveCollections = [
                { name: 'movies2026', type: 'movie' },
                { name: 'tvshows2026', type: 'tv' }
              ];

              for (const c of mediaLiveCollections) {
                // eslint-disable-next-line no-await-in-loop
                const rows = await db.collection(c.name).find(
                  {},
                  {
                    sort: { $vector: embedding },
                    includeSimilarity: true,
                    limit: Math.min(120, Math.max(limit * 8, 50)),
                    projection: { $vector: 0 }
                  }
                ).toArray();

                for (const row of rows) {
                  pushLive(c.type, row, {
                    similarity: row?.$similarity,
                    popularity: row?.popularity
                  });
                }

                // If we already have enough candidates, avoid extra vector calls.
                if (liveMatches.length >= (limit * 4)) break;
              }
            }

            if (['boardgames', 'boardgame', 'all'].includes(requestedScope)) {
              const boardgameCollection = getCollection({ name: 'bgg_board_games', type: 'boardgame', keyspace: 'boardgames' });
              const rows = await boardgameCollection.find(
                {},
                {
                  sort: { $vector: embedding },
                  includeSimilarity: true,
                  limit: Math.min(120, Math.max(limit * 8, 50)),
                  projection: { $vector: 0 }
                }
              ).toArray();

              for (const row of rows) {
                pushLive('boardgame', row, {
                  similarity: row?.$similarity,
                  boardgamerank: row?.boardgamerank
                });
              }
            }
          } catch (e) {
            console.warn('[autocomplete] live vector lookup failed:', e?.message || e);
          }

          if (liveMatches.length > 0) {
            liveMatches.sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
            return returnAutocomplete({ results: liveMatches.slice(0, limit), source: 'astra-live-vector' });
          }

          return returnAutocomplete({ results: [], source: 'astra-empty' });
      }

      case "similar": {
        const itemId = qs.id;
        const limit = parseInt(qs.limit) || 6;
        if (!itemId) return { statusCode: 400, body: JSON.stringify({ error: "Missing item ID" }) };

        console.log(`[Similar] Searching for vector for item: ${itemId}`);

        const allCollections = [
          { name: 'movies2026', type: 'movie' },
          { name: 'tvshows2026', type: 'tv' }
        ];
        
        // 1. Find the source item and its vector
        let sourceVector = null;
        let sourceItem = null;
        for (const collInfo of allCollections) {
            try {
                const collection = db.collection(collInfo.name);
                const result = await collection.findOne({ _id: itemId }, { projection: { $vector: 1, title: 1, name: 1, overview: 1, genres: 1 } });
                if (result) {
                     sourceItem = result;
                     console.log(`[Similar] Found item in ${collInfo.name}. Vector present: ${!!result.$vector}`);
                     if (result.$vector) {
                        // Ensure vector is a plain array (handle driver specifics)
                        if (Array.isArray(result.$vector)) {
                            sourceVector = result.$vector;
                        } else if (result.$vector._vector && Array.isArray(result.$vector._vector)) {
                             sourceVector = result.$vector._vector;
                        } else if (result.$vector.data && Array.isArray(result.$vector.data)) {
                             // Fallback for some other driver versions
                             sourceVector = result.$vector.data;
                        }
                     }
                     break;
                }
            } catch (e) {
                console.error(`[Similar] Error checking collection ${collInfo.name}:`, e);
            }
        }

        // Some legacy docs store vectors in a non-array binary wrapper. If so,
        // create a query embedding from source text.
        if (!sourceVector && sourceItem) {
          try {
            const sourceText = [sourceItem.title || sourceItem.name || '', sourceItem.overview || '']
              .join('\n')
              .trim();
            if (sourceText) {
              sourceVector = await generateEmbedding(sourceText.slice(0, 6000));
              console.log('[Similar] Using generated embedding fallback for source item');
            }
          } catch (e) {
            console.warn('[Similar] Failed to generate fallback embedding:', e?.message || e);
          }
        }

        if (!sourceVector) {
          console.log("[Similar] No source vector found. Falling back to Genre match.");
          
          let sourceGenres = sourceItem?.genres || null;
          // Find genres from source item if we don't already have it
          if (!sourceGenres) {
            for (const collInfo of allCollections) {
                 try {
                     const result = await db.collection(collInfo.name).findOne({ _id: itemId }, { projection: { genres: 1 } });
                     if (result && result.genres) {
                         sourceGenres = result.genres; // Array of objects or strings
                         break;
                     }
                 } catch(e) {}
            }
          }
          
          if (!sourceGenres || sourceGenres.length === 0) {
              return { statusCode: 200, body: JSON.stringify({ results: [] }) };
          }
          
          // Normalize genres to strings
          const genreNames = sourceGenres.map(g => typeof g === 'object' ? g.name : g).filter(Boolean);
          if (genreNames.length === 0) return { statusCode: 200, body: JSON.stringify({ results: [] }) };

          // Query by genre
          let genreResults = [];
          for (const collInfo of allCollections) {
               try {
                   const movies = await db.collection(collInfo.name).find(
                       {
                         $or: [
                           { "genres.name": { $in: genreNames } },
                           { "genres": { $in: genreNames } }
                         ]
                       }, 
                       { limit: limit + 2, sort: { popularity: -1 } } 
                   ).toArray();
                   
                   movies.forEach(m => {
                       if (m._id !== itemId) {
                           m.content_type = collInfo.type;
                           genreResults.push(m);
                       }
                   });
               } catch(e) {}
          }
          
          // Sort by popularity as proxy for quality match
          genreResults.sort((a,b) => (b.popularity || 0) - (a.popularity || 0));
          const finalFallback = genreResults.slice(0, limit).map(item => ({ ...item, id: item._id }));
          return { statusCode: 200, body: JSON.stringify({ results: finalFallback }) };
        }

        // 2. Query BOTH collections
        let allSimilarResults = [];
        for (const collInfo of allCollections) {
            try {
                console.log(`[Similar] Querying ${collInfo.name} for similar items...`);
                const collection = db.collection(collInfo.name);
                const items = await collection.find(
                  {}, 
                  { sort: { $vector: sourceVector }, limit: limit + 5, includeSimilarity: true }
                ).toArray();

                console.log(`[Similar] Found ${items.length} items in ${collInfo.name}`);

                items.forEach(r => {
                    if (r._id !== itemId) {
                        r.content_type = collInfo.type;
                        allSimilarResults.push(r);
                    }
                });
            } catch (e) {
                console.error(`[Similar] Error querying ${collInfo.name}:`, e);
            }
        }


        allSimilarResults.sort((a, b) => (b.$similarity || 0) - (a.$similarity || 0));
        const finalResults = allSimilarResults.slice(0, limit).map(item => ({ ...item, id: item._id }));

        return { statusCode: 200, body: JSON.stringify({ results: finalResults }) };
      }

      // Taste-based recommendations. The caller supplies weighted seed items
      // (positive = liked/wanted, negative = disliked); the same endpoint can later be
      // fed seeds from friends' ratings for social recommendations.
      case "recommend": {
        let reqBody = {};
        try { reqBody = JSON.parse(event.body || '{}'); } catch (_) { /* fall through to validation */ }
        const recType = ['movie', 'tvshow', 'boardgame', 'book'].includes(reqBody.content_type) ? reqBody.content_type : 'movie';
        const recLimit = Math.min(parseInt(reqBody.limit) || 12, 30);
        const rawSeeds = (Array.isArray(reqBody.seeds) ? reqBody.seeds : [])
          .map(s => ({ id: String(s?.id ?? ''), weight: Number(s?.weight) }))
          .filter(s => s.id && Number.isFinite(s.weight) && s.weight !== 0);
        if (rawSeeds.length === 0) return { statusCode: 200, body: JSON.stringify({ results: [], reason: 'no_seeds' }) };

        const collInfo = {
          movie: { name: 'movies2026', type: 'movie' },
          tvshow: { name: 'tvshows2026', type: 'tv' },
          boardgame: { name: 'bgg_board_games', type: 'boardgame', keyspace: 'boardgames' },
          book: { name: 'books2026', type: 'book' }
        }[recType];
        const coll = getCollection(collInfo);
        const docKey = (d) => String(recType === 'boardgame' ? (d.bggid ?? d._id) : d._id);
        const docTitle = (d) => d.title || d.name || '';

        const byWeight = [...rawSeeds].sort((a, b) => b.weight - a.weight);
        const positives = byWeight.filter(s => s.weight > 0).slice(0, 30);
        const negatives = byWeight.filter(s => s.weight < 0).slice(-10);
        const picked = [...positives, ...negatives];
        const pickedIds = picked.map(s => s.id);
        const idFilter = recType === 'boardgame'
          ? { $or: [{ bggid: { $in: pickedIds.map(Number).filter(Number.isFinite) } }, { _id: { $in: pickedIds } }] }
          : { _id: { $in: pickedIds } };
        const seedDocs = await coll.find(idFilter, { projection: { $vector: 1, title: 1, name: 1, bggid: 1 } }).toArray();
        const docById = new Map(seedDocs.map(d => [docKey(d), d]));

        const unit = (v) => {
          const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
          return n ? v.map(x => x / n) : null;
        };
        let taste = null;
        const seedQueries = [];
        for (const s of picked) {
          const d = docById.get(s.id);
          const vec = d ? unit(toVectorArray(d.$vector) || []) : null;
          if (!vec) continue;
          if (!taste) taste = new Array(vec.length).fill(0);
          // Dislikes push the profile away, but less strongly than likes pull it in.
          const w = s.weight > 0 ? s.weight : s.weight * 0.5;
          for (let i = 0; i < vec.length; i++) taste[i] += w * vec[i];
          if (s.weight > 0) seedQueries.push({ vec, weight: s.weight, title: docTitle(d) });
        }
        taste = taste ? unit(taste) : null;
        if (!taste) return { statusCode: 200, body: JSON.stringify({ results: [], reason: 'no_vectors' }) };

        // Overall taste plus the strongest individual likes, so a multi-faceted
        // profile (e.g. horror and romcoms) isn't averaged into mush.
        const queries = [
          { vec: taste, weight: 1.0, title: null },
          ...seedQueries.slice(0, 3).map(q => ({ vec: q.vec, weight: 0.6 * Math.min(1, q.weight), title: q.title }))
        ];
        const exclude = new Set([...rawSeeds.map(s => s.id), ...(Array.isArray(reqBody.exclude) ? reqBody.exclude.map(String) : [])]);
        const minVotes = recType === 'movie' || recType === 'tvshow' ? 25 : 0;

        const hits = await Promise.all(queries.map(q =>
          coll.find({}, { sort: { $vector: q.vec }, limit: 40, includeSimilarity: true, projection: { $vector: 0 } }).toArray()
            .catch(() => [])
        ));

        const scored = new Map();
        hits.forEach((docs, qi) => {
          for (const d of docs) {
            const key = docKey(d);
            if (exclude.has(key) || (d.vote_count != null && Number(d.vote_count) < minVotes)) continue;
            const contribution = queries[qi].weight * (d.$similarity || 0);
            const entry = scored.get(key) || { doc: d, score: 0, bestSeed: null, bestSeedScore: 0 };
            entry.score += contribution;
            if (queries[qi].title && contribution > entry.bestSeedScore) {
              entry.bestSeed = queries[qi].title;
              entry.bestSeedScore = contribution;
            }
            scored.set(key, entry);
          }
        });

        const ranked = [...scored.values()]
          .map(e => ({ ...e, score: e.score + 0.03 * Math.log10(1 + Number(e.doc.vote_count || e.doc.usersrated || 0)) }))
          .sort((a, b) => b.score - a.score);

        // Diversify: no single seed (or the overall-taste query) may fill more than a
        // third of the list on the first pass; leftovers backfill if sources run dry.
        const perSourceCap = Math.max(2, Math.ceil(recLimit / 3));
        const used = new Map();
        const chosen = [];
        const leftovers = [];
        for (const e of ranked) {
          const source = e.bestSeed || '__taste__';
          if ((used.get(source) || 0) < perSourceCap) {
            used.set(source, (used.get(source) || 0) + 1);
            chosen.push(e);
          } else {
            leftovers.push(e);
          }
          if (chosen.length >= recLimit) break;
        }
        const results = [...chosen, ...leftovers].slice(0, recLimit)
          .map(e => ({ ...e.doc, id: docKey(e.doc), content_type: collInfo.type, because: e.bestSeed }));

        return { statusCode: 200, body: JSON.stringify({ results }) };
      }

      case "similar_books": {
        const bookId = qs.id;
        const limit = parseInt(qs.limit) || 6;
        if (!bookId) return { statusCode: 400, body: JSON.stringify({ error: "Missing book ID" }) };

        try {
          const collection = getCollection({ name: 'books2026', type: 'book' });
          const source = await collection.findOne({ _id: bookId.toString() }, { projection: { $vector: 1 } });
          const sourceVectorArray = toVectorArray(source?.$vector);
          if (!sourceVectorArray) {
            return { statusCode: 200, body: JSON.stringify({ results: [] }) };
          }
          const items = await collection.find(
            {},
            { sort: { $vector: sourceVectorArray }, limit: limit + 1, includeSimilarity: true, projection: { $vector: 0 } }
          ).toArray();
          const results = items
            .filter(item => item._id !== bookId.toString())
            .slice(0, limit)
            .map(item => ({ ...item, id: item._id, content_type: 'book' }));
          return { statusCode: 200, body: JSON.stringify({ results }) };
        } catch (e) {
          console.error('[Similar Books] Error:', e);
          return { statusCode: 200, body: JSON.stringify({ results: [] }) };
        }
      }

      case "similar_boardgames": {
        const gameId = qs.id;
        const limit = parseInt(qs.limit) || 6;
        if (!gameId) return { statusCode: 400, body: JSON.stringify({ error: "Missing game ID" }) };

        console.log(`[Similar Boardgames] Searching for similar games to: ${gameId}`);

        const boardgameCollection = { name: 'bgg_board_games', type: 'boardgame', keyspace: 'boardgames' };
        
        try {
          const collection = getCollection(boardgameCollection);
          
          // Try to find the source game by bggid first (like details does), then _id
          const numericId = parseInt(gameId, 10);
          let sourceGame = await collection.findOne({ bggid: numericId }, { projection: { $vector: 1, bggid: 1 } });
          if (!sourceGame) {
            sourceGame = await collection.findOne({ bggid: gameId.toString() }, { projection: { $vector: 1, bggid: 1 } });
          }
          if (!sourceGame) {
            sourceGame = await collection.findOne({ _id: gameId }, { projection: { $vector: 1, bggid: 1 } });
          }
          
          if (!sourceGame || !sourceGame.$vector) {
            console.log("[Similar Boardgames] No vector found, falling back to category match");
            
            // Also try multiple lookup methods for the full game
            let fullGame = await collection.findOne({ bggid: numericId });
            if (!fullGame) fullGame = await collection.findOne({ bggid: gameId.toString() });
            if (!fullGame) fullGame = await collection.findOne({ _id: gameId });
            
            if (!fullGame) {
              return { statusCode: 200, body: JSON.stringify({ results: [] }) };
            }
            
            const categories = [];
            for (let i = 0; i < 10; i++) {
              if (fullGame[`category${i}`]) categories.push(fullGame[`category${i}`]);
            }
            
            if (categories.length === 0) {
              return { statusCode: 200, body: JSON.stringify({ results: [] }) };
            }
            
            const orConditions = categories.map(cat => ({
              [`category0`]: cat
            }));
            
            const similarGames = await collection.find(
              { $or: orConditions },
              { limit: limit + 5 }
            ).toArray();
            
            // Sort in memory by average rating
            similarGames.sort((b,a) => (b.boardgamerank || 0) - (a.boardgamerank || 0));
            
            // Exclude source game by bggid
            const sourceBggid = fullGame.bggid;
            const filtered = similarGames.filter(g => g.bggid !== sourceBggid && g._id !== gameId).slice(0, limit);
            return { statusCode: 200, body: JSON.stringify({ 
              results: filtered.map(g => ({ ...g, id: g.bggid || g._id, content_type: 'boardgame' })) 
            }) };
          }
          
          let sourceVector = sourceGame.$vector;
          if (!Array.isArray(sourceVector)) {
            if (sourceVector._vector && Array.isArray(sourceVector._vector)) {
              sourceVector = sourceVector._vector;
            } else if (sourceVector.data && Array.isArray(sourceVector.data)) {
              sourceVector = sourceVector.data;
            }
          }
          
          console.log(`[Similar Boardgames] Using vector search`);
          const similarGames = await collection.find(
            {},
            { sort: { $vector: sourceVector }, limit: limit + 5, includeSimilarity: true }
          ).toArray();
          
          // Exclude source game by bggid
          const sourceBggid = sourceGame.bggid;
          const filtered = similarGames.filter(g => g.bggid !== sourceBggid && g._id !== gameId).slice(0, limit);
          filtered.sort((a, b) => (b.$similarity || 0) - (a.$similarity || 0));
          
          return { statusCode: 200, body: JSON.stringify({ 
            results: filtered.map(g => ({ ...g, id: g.bggid || g._id, content_type: 'boardgame' })) 
          }) };
          
        } catch (e) {
          console.error(`[Similar Boardgames] Error:`, e);
          return { statusCode: 500, body: JSON.stringify({ error: e.message }) };
        }
      }

      case "person_lookup": {
        const names = String(qs.names || "").split("|").map(n => n.trim().toLowerCase()).filter(Boolean).slice(0, 60);
        if (!names.length) return { statusCode: 200, body: JSON.stringify({ people: {} }) };
        const docs = await db.collection('people2026')
          .find({ name_lower: { $in: names } }, { projection: { name: 1, name_lower: 1, popularity: 1 } })
          .toArray();
        const people = {};
        for (const d of docs) {
          if (!people[d.name_lower] || (d.popularity || 0) > (people[d.name_lower].popularity || 0)) {
            people[d.name_lower] = { id: d._id, name: d.name, popularity: d.popularity || 0 };
          }
        }
        return { statusCode: 200, body: JSON.stringify({ people }) };
      }

      case "person_details": {
        const people = db.collection('people2026');
        let person = null;
        if (qs.id) person = await people.findOne({ _id: String(qs.id) }, { projection: { $vector: 0 } });
        else if (qs.name) {
          const matches = await people.find({ name_lower: String(qs.name).trim().toLowerCase() }, { projection: { $vector: 0 } }).toArray();
          matches.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
          person = matches[0] || null;
        }
        if (!person) return { statusCode: 404, body: JSON.stringify({ error: "Person not found" }) };
        let books = [];
        if ((person.roles || []).includes('author')) {
          try {
            const docs = await getCollection({ name: 'books2026', type: 'book' })
              .find({ authors: person.name }, { projection: { title: 1, release_year: 1, rating: 1, ratings_count: 1 }, sort: { ratings_count: -1 }, limit: 60 })
              .toArray();
            books = docs.map(b => ({ id: b._id, title: b.title, year: b.release_year, rating: b.rating, ratings_count: b.ratings_count }));
          } catch (e) {
            console.error('[person_details] book lookup failed:', e.message);
          }
        }
        return { statusCode: 200, body: JSON.stringify({ person: { ...person, id: person._id, books } }) };
      }

      default:
        return { statusCode: 400, body: JSON.stringify({ error: "Invalid action" }) };
    }
  } catch (err) {
    console.error("Astra DB error:", err);
    if (isDbUnavailableError(err)) return dbUnavailableResponse();
    return { statusCode: 500, body: JSON.stringify({ error: err?.message || String(err) }) };
  }
}
