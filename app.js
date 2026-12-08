const ANILIST_API = "https://graphql.anilist.co";
const JIKAN_API = "https://api.jikan.moe/v4";
const OTA_BASE = "https://otakudesu-anime-api.vercel.app";
const OTA_SEARCH = `${OTA_BASE}/api/v1/search`;
const OTA_FALLBACK_BASE = "https://otakudesu-api.vercel.app";
const ANIME_FORMAT_GROUPS = [
  { formats: ["TV", "TV_SHORT"], jikanType: "tv" },
  { formats: ["MOVIE"], jikanType: "movie" },
  { formats: ["OVA"], jikanType: "ova" },
  { formats: ["ONA"], jikanType: "ona" }
];
const ANIME_FORMAT_LIMIT = 1000;
const JIKAN_FORMAT_LIMIT = 250;
const STREAMING_SOURCE_CACHE_MS = 24 * 60 * 60 * 1000;

let popular = [], catalog = [], archive = [];
let anilistBlockedUntil = 0;
let lastAniListRequest = 0;
let lastJikanRequest = 0;
let catalogSyncPromise = null;
let activeDetailsRequest = 0;
const jikanStreamingRequests = new Map();
const $ = id => document.getElementById(id);
const titleOf = a => a.title?.english || a.title?.romaji || a.title?.native || a.title || "Untitled";
const clean = s => (s || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password ? url.href : "";
  } catch (_) {
    return "";
  }
}

function normalizeStreamingSources(sources) {
  const seen = new Set();
  return (Array.isArray(sources) ? sources : [])
    .map(source => ({
      site: String(source.site || source.name || "Platform resmi").trim(),
      url: safeHttpsUrl(source.url)
    }))
    .filter(source => {
      if (!source.url || new URL(source.url).hostname.toLowerCase().includes("otakudesu") || seen.has(source.url)) return false;
      seen.add(source.url);
      return true;
    });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("execreations-anime-archive", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("anime")) db.createObjectStore("anime", { keyPath: "key" });
      if (!db.objectStoreNames.contains("episodes")) db.createObjectStore("episodes", { keyPath: "animeKey" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function dbPut(storeName, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function dbPutMany(storeName, values) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    values.forEach(value => store.put(value));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB write aborted"));
  });
}

async function dbGetAll(storeName) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const request = tx.objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveAnime(anime) {
  const existing = await getCachedAnime(anime.key);
  await dbPut("anime", existing ? { ...existing, ...anime, episodes: anime.episodes || existing.episodes } : anime);
}

async function getCachedAnime(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("anime", "readonly");
    const request = tx.objectStore("anime").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function gql(query, variables = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const blockedWait = Math.max(0, anilistBlockedUntil - Date.now());
    if (blockedWait) await new Promise(resolve => setTimeout(resolve, blockedWait));
    const wait = Math.max(0, 1000 - (Date.now() - lastAniListRequest));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    lastAniListRequest = Date.now();
    const response = await fetchWithTimeout(ANILIST_API, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables })
    });
    if (response.status === 429) {
      const retryAfter = Math.min(120, Math.max(30, Number(response.headers.get("Retry-After")) || 30));
      anilistBlockedUntil = Date.now() + retryAfter * 1000;
      if (attempt === 1) throw new Error("AniList rate limit reached (429)");
      continue;
    }
    if (!response.ok) throw new Error("AniList request failed: " + response.status);
    const json = await response.json();
    if (json.errors) throw new Error(json.errors[0].message);
    return json.data;
  }
  throw new Error("AniList request failed after retry");
}

async function jikanFetch(path, includeResponse = false) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = Math.max(0, 1100 - (Date.now() - lastJikanRequest));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    lastJikanRequest = Date.now();
    const response = await fetchWithTimeout(`${JIKAN_API}${path}`, { headers: { Accept: "application/json" } });
    if (response.status === 429) {
      if (attempt === 2) throw new Error("Jikan rate limit reached (429)");
      const retryAfter = Math.min(10, Number(response.headers.get("Retry-After")) || 2);
      await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
      continue;
    }
    if (!response.ok) throw new Error("Jikan request failed: " + response.status);
    const json = await response.json();
    return includeResponse ? json : json.data || [];
  }
  return [];
}

function getJikanStreamingSources(malId) {
  const id = Number(malId);
  if (!Number.isInteger(id) || id < 1) return Promise.resolve([]);
  if (!jikanStreamingRequests.has(id)) {
    const request = (async () => {
      const wait = Math.max(0, 1100 - (Date.now() - lastJikanRequest));
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      lastJikanRequest = Date.now();
      const response = await fetchWithTimeout(
        `${JIKAN_API}/anime/${id}/streaming`,
        { headers: { Accept: "application/json" } },
        6000
      );
      if (!response.ok) throw new Error("Jikan streaming request failed: " + response.status);
      const json = await response.json();
      return normalizeStreamingSources(json.data || []);
    })().finally(() => jikanStreamingRequests.delete(id));
    jikanStreamingRequests.set(id, request);
  }
  return jikanStreamingRequests.get(id);
}

async function otaFetch(path) {
  const candidates = [path];
  if (path.startsWith(OTA_BASE)) {
    candidates.push(path.replace(OTA_BASE, OTA_FALLBACK_BASE)
      .replace("/api/v1/ongoing/", "/api/ongoing/")
      .replace("/api/v1/completed/", "/api/completed/")
      .replace("/api/v1/search/", "/api/search/")
      .replace("/api/v1/home", "/api/home"));
  }
  let lastError;
  for (const candidate of [...new Set(candidates)]) {
    try {
      const response = await fetchWithTimeout(candidate, { headers: { Accept: "application/json" } }, 7000);
      if (!response.ok) throw new Error("Otakudesu API failed: " + response.status);
      return await response.json();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Otakudesu API is unavailable");
}

function arrayFrom(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  for (const key of ["data", "anime", "list", "results", "ongoing", "completed"]) {
    if (Array.isArray(value[key])) return value[key];
  }
  for (const key of Object.keys(value)) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

function otaItem(item, statusHint = "UNKNOWN") {
  const slug = item.slug || item.endpoint || item.url?.split("/").filter(Boolean).pop() ||
    item.id || item.title?.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const title = item.title || item.name || item.anime_title || item.judul || "Untitled";
  const cover = item.image || item.poster || item.thumbnail || item.coverImage?.large || "";
  return {
    key: `ota:${slug}`,
    slug,
    title,
    cover,
    format: item.type || item.format || "TV",
    year: item.year || item.tahun || "",
    status: item.status || statusHint,
    genre: item.genre || item.genres || [],
    description: item.sinopsis || item.description || "",
    source: "otakudesu",
    episodes: item.episode_list || item.episodes || []
  };
}

function syncAnimeCatalog() {
  if (!catalogSyncPromise) {
    catalogSyncPromise = (async () => {
      if (!await syncAniListArchive()) await syncJikanArchive();
      return dbGetAll("anime");
    })().finally(() => {
      catalogSyncPromise = null;
    });
  }
  return catalogSyncPromise;
}

function anilistItem(item) {
  return {
    key: `anilist:${item.id}`,
    slug: String(item.id),
    malId: item.idMal || null,
    title: item.title.english || item.title.romaji || item.title.native || "Untitled",
    cover: item.coverImage?.extraLarge || item.coverImage?.large || "",
    format: item.format || "TV",
    year: item.seasonYear || "",
    status: item.status || "UNKNOWN",
    genre: item.genres || [],
    popularity: item.popularity || 0,
    score: item.averageScore || 0,
    ...(Array.isArray(item.streamingEpisodes)
      ? { streamingEpisodes: item.streamingEpisodes, streamingCheckedAt: Date.now() }
      : {}),
    ...(Array.isArray(item.externalLinks)
      ? {
          anilistStreamingSources: normalizeStreamingSources(item.externalLinks
            .filter(link => link.type === "STREAMING" && !link.isDisabled)),
          anilistStreamingCheckedAt: Date.now()
        }
      : {}),
    description: clean(item.description),
    source: "anilist",
    episodes: item.episodes || 0
  };
}

function hasFullFormatCoverage(items) {
  const cached = Array.from(items);
  return ANIME_FORMAT_GROUPS.every(group =>
    cached.filter(anime => anime.source === "anilist" && group.formats.includes(anime.format)).length >= ANIME_FORMAT_LIMIT
  );
}

async function syncAniListArchive() {
  let synced = 0;
  let cachedByKey = new Map();
  try {
    cachedByKey = new Map((await dbGetAll("anime")).map(anime => [anime.key, anime]));
    for (const group of ANIME_FORMAT_GROUPS) {
      const formats = group.formats.join(",");
      const query = `query($page:Int){Page(page:$page,perPage:50){media(type:ANIME,format_in:[${formats}],isAdult:false,sort:POPULARITY_DESC){id idMal title{romaji english native}description(asHtml:false)coverImage{extraLarge large}episodes seasonYear format status genres popularity averageScore streamingEpisodes{title thumbnail url site}}}}`;
      let groupCount = 0;
      for (let page = 1; page <= ANIME_FORMAT_LIMIT / 50; page++) {
        const data = await gql(query, { page });
        const items = data.Page.media || [];
        if (!items.length) break;
        const updates = items.map(item => {
          const anime = anilistItem(item);
          const existing = cachedByKey.get(anime.key);
          const merged = existing
            ? { ...existing, ...anime, episodes: anime.episodes || existing.episodes }
            : anime;
          cachedByKey.set(anime.key, merged);
          return merged;
        });
        await dbPutMany("anime", updates);
        groupCount += updates.length;
        synced += updates.length;
        if (page === 1) await Promise.all([loadPopular(), loadCatalog()]);
        if (items.length < 50 || groupCount >= ANIME_FORMAT_LIMIT) break;
      }
      await Promise.all([loadPopular(), loadCatalog()]);
    }
    return synced > 0 || hasFullFormatCoverage(cachedByKey.values());
  } catch (error) {
    console.warn("AniList archive fallback issue:", error);
    return hasFullFormatCoverage(cachedByKey.values());
  }
}

function jikanItem(item) {
  return {
    key: `jikan:${item.mal_id}`,
    slug: String(item.mal_id),
    malId: item.mal_id,
    title: item.title_english || item.title || "Untitled",
    cover: item.images?.webp?.large_image_url || item.images?.jpg?.large_image_url || "",
    format: item.type || "TV",
    year: item.year || "",
    status: item.status === "Finished Airing" ? "FINISHED" : item.status === "Currently Airing" ? "RELEASING" : item.status || "UNKNOWN",
    genre: (item.genres || []).map(genre => genre.name),
    popularity: item.members || 0,
    score: Math.round((item.score || 0) * 10),
    description: item.synopsis || "",
    source: "jikan",
    episodes: item.episodes || 0
  };
}

async function syncJikanArchive() {
  try {
    for (const group of ANIME_FORMAT_GROUPS) {
      let groupCount = 0;
      for (let page = 1; page <= JIKAN_FORMAT_LIMIT / 25; page++) {
        const items = await jikanFetch(`/anime?sfw=true&type=${group.jikanType}&order_by=members&sort=desc&limit=25&page=${page}`);
        if (!items.length) break;
        await dbPutMany("anime", items.map(jikanItem));
        groupCount += items.length;
        if (page === 1) await Promise.all([loadPopular(), loadCatalog()]);
        if (items.length < 25 || groupCount >= JIKAN_FORMAT_LIMIT) break;
      }
      await Promise.all([loadPopular(), loadCatalog()]);
    }
  } catch (error) {
    console.warn("Secondary archive sync issue:", error);
  }
  return dbGetAll("anime");
}

const airingQuery = `query ($now:Int,$end:Int) { Page(page:1,perPage:12) { airingSchedules(airingAt_greater:$now,airingAt_lesser:$end,sort:TIME) { episode airingAt media { id title{romaji english} coverImage{medium} format } } } }`;

function aniCard(a) {
  return `<article class="anime-card" data-id="${a.id}"><img loading="lazy" src="${a.coverImage?.large || a.cover}" alt="${titleOf(a)}"><h3>${titleOf(a)}</h3><p>${a.format || "ANIME"} · ${a.seasonYear || a.year || "—"} · ★ ${a.averageScore ? (a.averageScore / 10).toFixed(1) : a.score ? (a.score / 10).toFixed(1) : "—"}</p></article>`;
}
function otaCard(a) {
  return `<article class="anime-card" data-key="${a.key}"><img loading="lazy" src="${a.cover || "https://via.placeholder.com/300x430?text=Anime"}" alt="${a.title}"><h3>${a.title}</h3><p>${a.format || "ANIME"} · ${a.year || "—"} · ${a.status === "FINISHED" ? "Tamat" : "Ongoing"}</p></article>`;
}
function bindCards(root) {
  root.querySelectorAll("[data-id]").forEach(el => el.addEventListener("click", () => openAniDetails(Number(el.dataset.id))));
  root.querySelectorAll("[data-key]").forEach(el => el.addEventListener("click", () => openOtaDetails(el.dataset.key)));
}

async function loadPopular() {
  popular = (await dbGetAll("anime"))
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
    .slice(0, 18);
  $("popularList").innerHTML = popular.map(a => a.key ? otaCard(a) : aniCard(a)).join("") || '<div class="loading">Katalog belum tersedia. Coba sinkronkan arsip nanti.</div>';
  bindCards($("popularList"));
}

async function loadCatalog(type = "TV") {
  const items = await dbGetAll("anime");
  catalog = ANIME_FORMAT_GROUPS.flatMap(group => {
    const seenMalIds = new Set();
    return items
      .filter(anime => group.formats.includes(String(anime.format || "").toUpperCase()))
      .sort((a, b) =>
        Number(b.source === "anilist") - Number(a.source === "anilist") ||
        (b.popularity || 0) - (a.popularity || 0)
      )
      .filter(anime => {
        if (!anime.malId) return true;
        if (seenMalIds.has(anime.malId)) return false;
        seenMalIds.add(anime.malId);
        return true;
      })
      .slice(0, ANIME_FORMAT_LIMIT);
  });
  document.querySelectorAll(".filter").forEach(button => {
    const type = button.dataset.filter;
    const count = catalog.filter(anime => type === "TV"
      ? ["TV", "TV_SHORT"].includes(String(anime.format || "").toUpperCase())
      : String(anime.format || "").toUpperCase() === type).length;
    button.textContent = `${button.dataset.label} (${count})`;
  });
  renderCatalog(type);
}

function renderCatalog(type = "TV") {
  const list = catalog.filter(a => {
    const format = (a.format || "").toUpperCase();
    return type === "TV" ? format === "TV" || format === "TV_SHORT" : format === type;
  });
  $("catalogList").innerHTML = list.length ? list.map(a => a.key ? otaCard(a) : aniCard(a)).join("") : '<div class="loading">Belum ada katalog tersimpan.</div>';
  bindCards($("catalogList"));
}

function justWatchTitleUrl(title, format) {
  const slug = String(title || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (!slug) return "";
  const type = String(format || "").toUpperCase() === "MOVIE" ? "movie" : "tv-show";
  return `https://www.justwatch.com/id/${type}/${slug}`;
}

async function loadAiring() {
  const now = Math.floor(Date.now() / 1000), end = now + 7 * 86400;
  try {
    const d = await gql(airingQuery, { now, end });
    const items = d.Page.airingSchedules;
    $("airingList").innerHTML = items.length ? items.map(x => `<article class="episode-card" data-id="${x.media.id}"><img loading="lazy" src="${x.media.coverImage?.medium || ""}" alt=""><div><b>EPISODE ${x.episode}</b><h3>${x.media.title.english || x.media.title.romaji}</h3><p>${new Date(x.airingAt * 1000).toLocaleString("id-ID", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</p></div></article>`).join("") : '<div class="loading">Belum ada jadwal tayang dalam 7 hari ke depan.</div>';
  } catch (_) {
    $("airingList").innerHTML = '<div class="loading">Jadwal sedang tidak dapat dimuat. Arsip lama tetap tersedia.</div>';
  }
  bindCards($("airingList"));
}

async function loadArchive() {
  archive = await dbGetAll("anime");
  archive.sort((a, b) => (b.status === "FINISHED") - (a.status === "FINISHED") || a.title.localeCompare(b.title));
  $("archiveList").innerHTML = archive.length ? archive.map(otaCard).join("") : '<div class="loading">Belum ada arsip tersimpan. Sinkronisasi sumber katalog sedang dicoba.</div>';
  bindCards($("archiveList"));
}

function showAnimeDetails(anime, existing = null, streamingSourcesLoading = false) {
  const cached = anilistItem(anime);
  fillDetails({
    key: cached.key,
    title: titleOf(anime),
    banner: anime.bannerImage || anime.coverImage?.extraLarge,
    cover: anime.coverImage?.extraLarge || anime.coverImage?.large || cached.cover,
    format: anime.format,
    year: anime.seasonYear,
    episodesCount: anime.episodes,
    score: anime.averageScore,
    status: anime.status,
    description: clean(anime.description),
    genres: anime.genres || [],
    siteUrl: anime.siteUrl,
    streamingEpisodes: anime.streamingEpisodes || [],
    streamingSources: normalizeStreamingSources([
      ...(cached.anilistStreamingSources || []),
      ...(existing?.jikanStreamingSources || [])
    ]),
    streamingSourcesLoading
  });
}

function showCachedDetails(cached) {
  fillDetails({
    key: cached.key,
    title: cached.title,
    cover: cached.cover,
    format: cached.format,
    year: cached.year,
    episodesCount: cached.episodes,
    score: cached.score,
    status: cached.status,
    description: cached.description,
    genres: cached.genre || [],
    siteUrl: "",
    streamingEpisodes: cached.streamingEpisodes || [],
    streamingSources: cached.streamingSources || normalizeStreamingSources([
      ...(cached.anilistStreamingSources || []),
      ...(cached.jikanStreamingSources || [])
    ]),
    streamingSourcesLoading: cached.streamingSourcesLoading || false,
    streamingSourcesError: cached.streamingSourcesError || false
  });
}

async function loadSupplementalStreamingSources(cached, requestId) {
  if (!cached.malId) return;
  try {
    const sources = await getJikanStreamingSources(cached.malId);
    const updated = {
      ...cached,
      jikanStreamingSources: sources,
      streamingSources: normalizeStreamingSources([...(cached.anilistStreamingSources || []), ...sources]),
      jikanStreamingCheckedAt: Date.now(),
      streamingSourcesLoading: false,
      streamingSourcesError: false
    };
    await saveAnime(updated);
    if (requestId === activeDetailsRequest && !$("detailModal").classList.contains("hidden")) {
      showCachedDetails(updated);
    }
  } catch (error) {
    console.warn("Unable to load additional streaming links from Jikan:", error);
    if (requestId === activeDetailsRequest && !$("detailModal").classList.contains("hidden")) {
      showCachedDetails({
        ...cached,
        streamingSources: normalizeStreamingSources([
          ...(cached.anilistStreamingSources || []),
          ...(cached.jikanStreamingSources || [])
        ]),
        streamingSourcesLoading: false,
        streamingSourcesError: true
      });
    }
  }
}

async function openAniDetails(id, cached = null, useMalId = false) {
  const requestId = ++activeDetailsRequest;
  try {
    const query = `query($id:Int,$idMal:Int){Media(id:$id,idMal:$idMal,type:ANIME){id idMal title{romaji english native}description(asHtml:false)coverImage{extraLarge large}bannerImage averageScore episodes seasonYear format status genres siteUrl streamingEpisodes{title thumbnail url site} externalLinks{site url type language isDisabled}}}`;
    const variables = useMalId ? { idMal: id } : { id };
    const data = await gql(query, variables);
    if (requestId !== activeDetailsRequest) return;
    if (!data.Media) throw new Error("Anime not found in AniList");
    const anime = data.Media;
    const cachedAnime = anilistItem(anime);
    const previous = await getCachedAnime(cachedAnime.key);
    const detailCache = {
      ...cachedAnime,
      jikanStreamingSources: previous?.jikanStreamingSources || [],
      jikanStreamingCheckedAt: previous?.jikanStreamingCheckedAt
    };
    await saveAnime(cachedAnime);
    const needsJikanRefresh = cachedAnime.malId && (!detailCache.jikanStreamingCheckedAt ||
      Date.now() - detailCache.jikanStreamingCheckedAt >= STREAMING_SOURCE_CACHE_MS);
    showAnimeDetails(anime, detailCache, Boolean(needsJikanRefresh));
    if (needsJikanRefresh) void loadSupplementalStreamingSources(detailCache, requestId);
  } catch (error) {
    console.warn("Unable to load AniList streaming links:", error);
    if (requestId !== activeDetailsRequest) return;
    if (cached) {
      showCachedDetails({ ...cached, streamingEpisodes: [] });
      const needsJikanRefresh = cached.malId && (!cached.jikanStreamingCheckedAt ||
        Date.now() - cached.jikanStreamingCheckedAt >= STREAMING_SOURCE_CACHE_MS);
      if (needsJikanRefresh) {
        showCachedDetails({ ...cached, streamingEpisodes: [], streamingSourcesLoading: true });
        void loadSupplementalStreamingSources(cached, requestId);
      }
    } else {
      toast("Detail dan tautan resmi anime tidak dapat dimuat saat ini.");
    }
  }
}

async function openCachedAniListDetails(cached) {
  const linksAreFresh = cached.streamingCheckedAt && Date.now() - cached.streamingCheckedAt < 24 * 60 * 60 * 1000;
  if (linksAreFresh) {
    const requestId = ++activeDetailsRequest;
    const needsJikanRefresh = cached.malId && (!cached.jikanStreamingCheckedAt ||
      Date.now() - cached.jikanStreamingCheckedAt >= STREAMING_SOURCE_CACHE_MS);
    showCachedDetails({ ...cached, streamingSourcesLoading: Boolean(needsJikanRefresh) });
    if (needsJikanRefresh) void loadSupplementalStreamingSources(cached, requestId);
    return;
  }
  return openAniDetails(Number(cached.slug), cached);
}

async function openOtaDetails(key) {
  const cached = await getCachedAnime(key);
  if (!cached) return toast("Anime tidak ditemukan.");
  if (cached.source === "anilist") return openCachedAniListDetails(cached);
  if (cached.source === "jikan") return openAniDetails(Number(cached.slug), cached, true);
  showCachedDetails(cached);
}

function fillDetails(a) {
  $("detailCover").style.backgroundImage = `linear-gradient(0deg,#14141700,#0002),url("${a.banner || a.cover}")`;
  $("detailTitle").textContent = a.title;
  $("detailMeta").textContent = `${a.format || "ANIME"} · ${a.year || "Tahun tidak diketahui"} · ${a.episodesCount || "?"} episode${a.score ? ` · ★ ${(a.score / 10).toFixed(1)}` : ""} · ${a.status || "UNKNOWN"}`;
  $("detailDescription").textContent = a.description || "Sinopsis belum tersedia.";
  $("detailGenres").innerHTML = (a.genres || []).map(g => `<span>${typeof g === "string" ? g : g.name}</span>`).join("");
  const streamingEpisodes = (a.streamingEpisodes || []).filter(episode => {
    try {
      const url = new URL(episode.url);
      return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
    } catch (_) {
      return false;
    }
  });
  const streamingSources = normalizeStreamingSources(a.streamingSources);
  const watchLink = $("watchBtn");
  if (streamingEpisodes.length) {
    watchLink.href = streamingEpisodes[0].url;
    watchLink.textContent = `▶ Tonton di ${streamingEpisodes[0].site || "sumber resmi"}`;
    watchLink.classList.remove("hidden");
  } else if (streamingSources.length) {
    watchLink.href = streamingSources[0].url;
    watchLink.textContent = `↗ Buka ${streamingSources[0].site}`;
    watchLink.classList.remove("hidden");
  } else {
    const availabilityUrl = justWatchTitleUrl(a.title, a.format);
    if (availabilityUrl) {
      watchLink.href = availabilityUrl;
      watchLink.textContent = "↗ Cek ketersediaan di JustWatch";
      watchLink.classList.remove("hidden");
    } else {
      watchLink.classList.add("hidden");
      watchLink.removeAttribute("href");
    }
  }
  $("anilistLink").style.display = a.siteUrl ? "inline-flex" : "none";
  if (a.siteUrl) $("anilistLink").href = a.siteUrl;
  const episodeArea = $("episodeArea");
  episodeArea.textContent = "";
  const heading = document.createElement("h3");
  heading.textContent = streamingEpisodes.length ? "Tautan episode resmi" : "Sumber tontonan resmi";
  episodeArea.appendChild(heading);
  if (streamingEpisodes.length) {
    const list = document.createElement("div");
    list.className = "episode-list";
    streamingEpisodes.forEach((episode, index) => {
      const link = document.createElement("a");
      link.className = "episode-button episode-link";
      link.href = episode.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = episode.title || `Episode ${index + 1}`;
      const source = document.createElement("small");
      source.textContent = episode.site || new URL(episode.url).hostname;
      link.appendChild(source);
      list.appendChild(link);
    });
    episodeArea.appendChild(list);
  }
  if (streamingSources.length) {
    const sourceHeading = document.createElement("h3");
    sourceHeading.textContent = "Platform streaming lain";
    episodeArea.appendChild(sourceHeading);
    const list = document.createElement("div");
    list.className = "episode-list";
    streamingSources.forEach(source => {
      const link = document.createElement("a");
      link.className = "episode-button episode-link";
      link.href = source.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = source.site;
      list.appendChild(link);
    });
    episodeArea.appendChild(list);
    const note = document.createElement("p");
    note.textContent = "Platform tercatat berdasarkan judul; login, biaya, dan ketersediaan wilayah ditentukan oleh layanan.";
    episodeArea.appendChild(note);
  }
  if (!streamingEpisodes.length && !streamingSources.length) {
    const message = document.createElement("p");
    message.textContent = a.streamingSourcesLoading
      ? "Sedang memeriksa platform lain. Tautan JustWatch tetap tersedia di atas."
      : a.streamingSourcesError
        ? "Platform tambahan tidak berhasil dimuat. Tautan JustWatch tetap tersedia di atas."
        : "AniList belum mencatat tautan episode langsung untuk judul ini. Cek halaman JustWatch untuk melihat layanan resmi yang tersedia di Indonesia; ketersediaan dan biaya mengikuti layanannya.";
    episodeArea.appendChild(message);
  }
  $("detailModal").classList.remove("hidden");
}

function toast(s) {
  $("toast").textContent = s;
  $("toast").classList.add("show");
  setTimeout(() => $("toast").classList.remove("show"), 2500);
}

$("heroInfo").addEventListener("click", () => {
  if (!popular[0]) return;
  if (popular[0].key) openOtaDetails(popular[0].key);
  else openAniDetails(popular[0].id, null);
});
$("exploreBtn").addEventListener("click", () => $("complete").scrollIntoView({ behavior: "smooth" }));
$("searchToggle").addEventListener("click", () => { $("searchPanel").classList.toggle("hidden"); $("searchInput").focus(); });
document.querySelectorAll("nav a").forEach(link => link.addEventListener("click", () => {
  document.querySelector("nav").classList.remove("mobile-open");
  $("menuToggle").setAttribute("aria-expanded", "false");
}));

$("searchBtn").addEventListener("click", async () => {
  const term = $("searchInput").value.trim();
  if (!term) return;
  const cached = await dbGetAll("anime");
  let results = cached.filter(a => a.title.toLowerCase().includes(term.toLowerCase()));
  if (!results.length) {
    try {
      const data = await gql(`query($search:String){Page(page:1,perPage:18){media(search:$search,type:ANIME,isAdult:false,sort:SEARCH_MATCH){id title{romaji english native}description(asHtml:false)coverImage{extraLarge large}episodes seasonYear format status genres}}}`, { search: term });
      results = data.Page.media.map(anilistItem);
      for (const anime of results) await saveAnime(anime);
    } catch (_) {}
  }
  if (!results.length) {
    try {
      const data = await jikanFetch(`/anime?q=${encodeURIComponent(term)}&limit=18&order_by=members&sort=desc`);
      results = data.map(jikanItem);
      for (const anime of results) await saveAnime(anime);
    } catch (_) {}
  }
  if (!results.length) {
    try {
      const json = await otaFetch(`${OTA_SEARCH}/${encodeURIComponent(term)}`);
      results = arrayFrom(json.data || json).map(item => otaItem(item));
    } catch (_) {}
  }
  $("catalogList").innerHTML = results.map(a => a.key ? otaCard(a) : aniCard(a)).join("") || '<div class="loading">Anime tidak ditemukan.</div>';
  bindCards($("catalogList"));
  $("catalogList").scrollIntoView({ behavior: "smooth" });
});
$("searchInput").addEventListener("keydown", e => { if (e.key === "Enter") $("searchBtn").click(); });

async function refreshAll() {
  await loadArchive();
  await syncAnimeCatalog();
  await Promise.all([loadPopular(), loadCatalog(), loadAiring(), loadArchive()]);
  toast(catalog.length ? `Katalog siap: ${catalog.length} anime (maks. 1.000 per kategori).` : "Sumber katalog sedang tidak tersedia; coba lagi nanti.");
}
$("refreshBtn").addEventListener("click", () => refreshAll().catch(() => toast("Sinkronisasi sebagian gagal.")));
$("syncArchiveBtn").addEventListener("click", () => refreshAll());

document.querySelectorAll(".filter").forEach(b => b.addEventListener("click", () => {
  document.querySelectorAll(".filter").forEach(x => x.classList.remove("active"));
  b.classList.add("active");
  renderCatalog(b.dataset.filter);
}));
document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => $(b.dataset.close).classList.add("hidden")));
$("menuToggle").addEventListener("click", () => {
  document.querySelector("nav").classList.toggle("mobile-open");
  const isOpen = document.querySelector("nav").classList.contains("mobile-open");
  $("menuToggle").setAttribute("aria-expanded", String(isOpen));
});
$("prevPopular").addEventListener("click", () => $("popularList").scrollBy({ left: -400, behavior: "smooth" }));
$("nextPopular").addEventListener("click", () => $("popularList").scrollBy({ left: 400, behavior: "smooth" }));

async function init() {
  await loadArchive();
  await Promise.all([loadPopular(), loadCatalog()]);
  if (popular[0]) {
    $("heroTitle").innerHTML = `${titleOf(popular[0]).split(" ").slice(0, 3).join(" ")}<br><span>recommended.</span>`;
    $("heroDesc").textContent = clean(popular[0].description).slice(0, 150) || "Temukan anime pilihanmu hari ini.";
    $("heroPoster").style.backgroundImage = `url("${popular[0].coverImage?.extraLarge || popular[0].coverImage?.large || popular[0].cover || ""}")`;
  }
  refreshAll().catch(error => {
    console.warn("Archive refresh failed; showing stored catalog:", error);
    toast("Sinkronisasi gagal. Katalog tersimpan tetap ditampilkan.");
  });
}
init().catch(error => { console.error(error); toast("API tidak tersedia. Data arsip tersimpan akan digunakan."); });
setInterval(() => syncAnimeCatalog().then(() => Promise.all([loadArchive(), loadCatalog(), loadPopular()])).catch(error => {
  console.warn("Scheduled catalog refresh failed:", error);
}), 24 * 60 * 60 * 1000);
