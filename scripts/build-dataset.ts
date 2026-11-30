/**
 * Build the precomputed fund summary dataset.
 *
 * Fetches the full scheme universe from MFapi.in, then each scheme's NAV history
 * with bounded concurrency, computes returns/CAGR, and writes:
 *   src/data/funds-summary.json   { meta, funds: FundSummary[] }
 *
 * Resumable: each scheme's raw NAV history is cached under scripts/.cache/raw/<code>.json.
 * A cache hit is reused only when the newest NAV date inside the file is still
 * within the recency window. File mtime is not freshness: a rewrite of a stale
 * history must not suppress the next fetch. Otherwise we pull the missing tail
 * (`?startDate=`) and merge it, so daily refreshes stay cheap without freezing
 * CAGR on the last full fetch.
 * Delete scripts/.cache/raw to force a full refetch.
 *
 * The summary file is written once, at the end. A rate-limited run must not replace
 * a full dataset with the handful of schemes that happened to refresh.
 *
 * Run with: npm run build:data
 * Env: MFAPI_BASE (default https://api.mfapi.in), MF_CONCURRENCY (default 8),
 *      MF_RATE_PER_MIN (default 180; api.mfapi.in allows 300/min per IP),
 *      MF_LIMIT (optional cap on number of schemes, for testing),
 *      MF_FORCE_WRITE=1 to overwrite even when the new file is much smaller.
 */
import fs from "node:fs";
import path from "node:path";
import { computeReturns, mergeNavPoints } from "../src/lib/returns.ts";
import { cleanCategory, slugify, assetType, deriveHouse } from "../src/lib/slug.ts";
import { hasRecentNav } from "../src/lib/freshness.ts";
import { isRankableName, isPlausibleCagr, isPlausibleShortReturn } from "../src/lib/eligibility.ts";
import type { FundSummary, SchemeListItem, SchemeDetail, Dataset } from "../src/lib/types.ts";

const BASE = process.env.MFAPI_BASE || "https://api.mfapi.in";
const CONCURRENCY = Number(process.env.MF_CONCURRENCY || 8);
const LIMIT = process.env.MF_LIMIT ? Number(process.env.MF_LIMIT) : Infinity;
/** Stay under api.mfapi.in's 300 requests/minute/IP cap. */
const RATE_PER_MIN = Number(process.env.MF_RATE_PER_MIN || 180);
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_PAUSE_MS = 60_000;

const DATA_DIR = path.join(process.cwd(), "src", "data");
const CACHE_DIR = path.join(process.cwd(), "scripts", ".cache");
const RAW_DIR = path.join(CACHE_DIR, "raw");
const OUT = path.join(DATA_DIR, "funds-summary.json");

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RAW_DIR, { recursive: true });
}

let nextSlotAt = 0;
let cooldownUntil = 0;
let rateChain: Promise<void> = Promise.resolve();
const SLOT_MS = Math.max(1, Math.ceil(RATE_WINDOW_MS / RATE_PER_MIN));

/**
 * Space every request evenly. A per-minute counter still releases a burst after
 * each 429 pause, and api.mfapi.in answers that burst with another 429.
 */
function acquireSlot(): Promise<void> {
  const run = rateChain.then(async () => {
    const now = Date.now();
    const start = Math.max(now, nextSlotAt, cooldownUntil);
    nextSlotAt = start + SLOT_MS;
    if (start > now) await sleep(start - now);
  });
  rateChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

function noteRateLimit() {
  const until = Date.now() + RATE_LIMIT_PAUSE_MS;
  cooldownUntil = Math.max(cooldownUntil, until);
  nextSlotAt = Math.max(nextSlotAt, until);
}

async function fetchJson<T>(url: string, retries = 3, timeoutMs = 20000): Promise<T> {
  let lastErr: unknown;
  let attempt = 0;
  let rateHits = 0;
  while (attempt <= retries && rateHits <= 8) {
    await acquireSlot();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { accept: "application/json" } });
      clearTimeout(timer);
      if (res.status === 429) {
        rateHits++;
        lastErr = new Error("rate-limited");
        noteRateLimit();
        if (rateHits > 8) break;
        console.warn(`[build-dataset] 429 rate limit; pausing ${RATE_LIMIT_PAUSE_MS / 1000}s`);
        await sleep(RATE_LIMIT_PAUSE_MS);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      attempt++;
      if (attempt <= retries) await sleep(500 * attempt + Math.random() * 300);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`fetch failed: ${url}`);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function toSummary(code: number, detail: SchemeDetail, fallbackName: string): FundSummary | null {
  if (!detail?.data?.length) return null;
  const name = detail.meta.scheme_name || fallbackName || `Scheme #${code}`;
  // Rank Direct-plan Growth options only — drop Regular plans and IDCW/Dividend variants.
  if (!isRankableName(name)) return null;
  const r = computeReturns(detail.data);
  if (r.latestNav == null) return null;
  const category = cleanCategory(detail.meta.scheme_category, name);
  const house = deriveHouse(name, detail.meta.fund_house);
  return {
    code,
    name,
    house,
    houseSlug: slugify(house),
    category,
    categorySlug: slugify(category),
    type: assetType(detail.meta.scheme_category, detail.meta.scheme_type, name),
    nav: r.latestNav,
    navDate: r.latestDate,
    today: r.today,
    m1: isPlausibleShortReturn("m1", r.m1) ? r.m1 : null,
    m6: isPlausibleShortReturn("m6", r.m6) ? r.m6 : null,
    y1: isPlausibleCagr("y1", r.cagr.y1) ? r.cagr.y1 : null,
    y3: isPlausibleCagr("y3", r.cagr.y3) ? r.cagr.y3 : null,
    y5: isPlausibleCagr("y5", r.cagr.y5) ? r.cagr.y5 : null,
    y10: isPlausibleCagr("y10", r.cagr.y10) ? r.cagr.y10 : null,
    spark: r.spark,
  };
}

function rawPath(code: number) {
  return path.join(RAW_DIR, `${code}.json`);
}

function cacheBytes(code: number): number {
  try {
    return fs.statSync(rawPath(code)).size;
  } catch {
    return 0;
  }
}

function readCache(code: number): SchemeDetail | null {
  const file = rawPath(code);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as SchemeDetail;
  } catch {
    return null;
  }
}

function writeCache(code: number, detail: SchemeDetail) {
  fs.writeFileSync(rawPath(code), JSON.stringify(detail));
}

function cacheIsFresh(detail: SchemeDetail | null): boolean {
  if (!detail?.data?.length) return false;
  return hasRecentNav(computeReturns(detail.data).latestDate);
}

/** Return the scheme's raw detail from cache, else fetch it and cache it. null on failure. */
async function loadOrFetch(item: SchemeListItem): Promise<SchemeDetail | null> {
  const cached = readCache(item.schemeCode);
  // Only the NAV date counts. A file touched today can still end in August.
  if (cacheIsFresh(cached)) return cached;

  if (cached?.data?.length) {
    const startDate = computeReturns(cached.data).latestDate;
    if (startDate) {
      try {
        const patch = await fetchJson<SchemeDetail>(
          `${BASE}/mf/${item.schemeCode}?startDate=${startDate}`,
        );
        if (patch?.data?.length) {
          const merged: SchemeDetail = {
            meta: patch.meta ?? cached.meta,
            data: mergeNavPoints(cached.data, patch.data),
            status: patch.status,
          };
          writeCache(item.schemeCode, merged);
          return merged;
        }
        return cached;
      } catch (err) {
        // A 429 already waited inside fetchJson. A second full-history fetch
        // would spend the same budget again, so keep the cached NAV instead.
        if (err instanceof Error && err.message === "rate-limited") return cached;
        /* incremental failed — try a full history fetch below */
      }
    }
  }

  try {
    const detail = await fetchJson<SchemeDetail>(`${BASE}/mf/${item.schemeCode}`);
    writeCache(item.schemeCode, detail);
    return detail;
  } catch {
    return cached;
  }
}

/** Newest NAV date in a cache file, read from the ends so we don't parse 1.4GB up front. */
function peekNewestIso(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, 4000));
    fs.readSync(fd, head, 0, head.length, 0);
    const tailLen = Math.min(800, size);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, Math.max(0, size - tailLen));
    const dates = `${head.toString("utf8")}\n${tail.toString("utf8")}`.match(/\d{2}-\d{2}-\d{4}/g) ?? [];
    let best: string | null = null;
    for (const raw of dates) {
      const [dd, mm, yyyy] = raw.split("-");
      const iso = `${yyyy}-${mm}-${dd}`;
      if (!best || iso > best) best = iso;
    }
    return best;
  } catch {
    return null;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

/**
 * Republish funds-summary.json from NAV caches whose latest date is still current.
 * No network. This is what the homepage reads, so a stale summary keeps showing
 * August CAGR after the raw histories have already moved on.
 */
function recomputeFromCache() {
  ensureDirs();
  const files = fs.readdirSync(RAW_DIR).filter((name) => name.endsWith(".json"));
  const done = new Map<number, FundSummary>();
  let stale = 0;
  let failed = 0;
  for (const name of files) {
    const code = Number(name.slice(0, -5));
    if (!Number.isFinite(code)) continue;
    const file = rawPath(code);
    const newest = peekNewestIso(file);
    if (!hasRecentNav(newest)) {
      stale++;
      continue;
    }
    const detail = readCache(code);
    const summary = detail ? toSummary(code, detail, "") : null;
    if (summary && hasRecentNav(summary.navDate)) done.set(code, summary);
    else if (summary) stale++;
    else failed++;
  }
  const funds = [...done.values()].sort((a, b) => (b.y5 ?? -1e9) - (a.y5 ?? -1e9));
  const previous = (() => {
    try {
      return (JSON.parse(fs.readFileSync(OUT, "utf8")) as Dataset).funds?.length ?? 0;
    } catch {
      return 0;
    }
  })();
  if (funds.length < 1000 && process.env.MF_FORCE_WRITE !== "1") {
    console.error(
      `[build-dataset] cache-only: kept existing ${previous} funds; only ${funds.length} caches have a current NAV (stale=${stale} failed=${failed}).`,
    );
    process.exitCode = 1;
    return;
  }
  const dataset: Dataset = {
    meta: {
      generatedAt: new Date().toISOString(),
      totalSchemes: files.length,
      computedSchemes: funds.length,
      source: "MFapi.in",
    },
    funds,
  };
  const tmp = `${OUT}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(dataset));
  fs.renameSync(tmp, OUT);
  console.log(
    `[build-dataset] cache-only: wrote ${funds.length} current funds (replaced ${previous}, stale=${stale} failed=${failed})`,
  );
}

async function main() {
  if (process.env.MF_CACHE_ONLY === "1") {
    recomputeFromCache();
    return;
  }
  ensureDirs();
  console.log(
    `[build-dataset] source=${BASE} concurrency=${CONCURRENCY} rate=${RATE_PER_MIN}/min`,
  );

  const universe = await fetchJson<SchemeListItem[]>(`${BASE}/mf`);
  const rankable = universe.filter((s) => isRankableName(s.schemeName));
  const schemes = rankable.slice(0, LIMIT === Infinity ? rankable.length : LIMIT);
  // Long histories first so live funds are refreshed before closed one-year plans.
  schemes.sort((a, b) => cacheBytes(b.schemeCode) - cacheBytes(a.schemeCode));
  const cachedCount = schemes.filter((s) => fs.existsSync(rawPath(s.schemeCode))).length;
  console.log(
    `[build-dataset] universe=${universe.length} rankable=${rankable.length} processing=${schemes.length} cached=${cachedCount} skippedNonRankable=${universe.length - rankable.length}`,
  );

  const done = new Map<number, FundSummary>();
  let processed = 0;
  let failed = 0;
  let stale = 0;

  function existingFundCount(): number {
    try {
      const raw = JSON.parse(fs.readFileSync(OUT, "utf8")) as Dataset;
      return raw.funds?.length ?? raw.meta?.computedSchemes ?? 0;
    } catch {
      return 0;
    }
  }

  function writeDataset(label: string): boolean {
    const funds = [...done.values()].sort((a, b) => (b.y5 ?? -1e9) - (a.y5 ?? -1e9));
    const previous = existingFundCount();
    // Partial progress lives in scripts/.cache/raw. Writing it here would replace
    // a complete listing with only the schemes fetched before a rate limit.
    // The previous file still contains Regular and dividend plans. A healthy
    // rebuild keeps Direct growth only (~13k of the old 37k), so the floor
    // has to allow that shrink and still reject a rate-limited handful.
    const collapsing = previous >= 1000 && funds.length < previous * 0.2;
    if (collapsing && process.env.MF_FORCE_WRITE !== "1") {
      console.error(
        `[build-dataset] ${label}: kept existing ${previous} funds; refusing to replace them with ${funds.length} (stale=${stale} failed=${failed}). Set MF_FORCE_WRITE=1 to override.`,
      );
      return false;
    }
    const dataset: Dataset = {
      meta: {
        generatedAt: new Date().toISOString(),
        totalSchemes: universe.length,
        computedSchemes: funds.length,
        source: "MFapi.in",
      },
      funds,
    };
    const tmp = `${OUT}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(dataset));
    fs.renameSync(tmp, OUT);
    console.log(`[build-dataset] ${label}: wrote ${funds.length} current funds (stale=${stale} failed=${failed})`);
    return true;
  }

  async function worker(item: SchemeListItem) {
    const detail = await loadOrFetch(item);
    // Summaries are always (re)computed here, so returns.ts fixes apply on every run.
    const summary = detail ? toSummary(item.schemeCode, detail, item.schemeName) : null;
    if (summary && hasRecentNav(summary.navDate)) done.set(item.schemeCode, summary);
    else if (summary) stale++;
    else failed++;
    processed++;
    if (processed % 500 === 0) {
      console.log(`[build-dataset] ${processed}/${schemes.length} (computed=${done.size} stale=${stale} failed=${failed})`);
    }
  }

  await pool(schemes, worker, CONCURRENCY);
  if (!writeDataset("done")) process.exitCode = 1;
}

async function pool<T>(items: T[], worker: (item: T) => Promise<void>, limit: number) {
  const executing = new Set<Promise<void>>();
  for (const item of items) {
    const p = worker(item).then(() => {
      executing.delete(p);
    });
    executing.add(p);
    if (executing.size >= limit) await Promise.race(executing);
  }
  await Promise.all(executing);
}

main().catch((err) => {
  console.error("[build-dataset] fatal:", err);
  process.exit(1);
});
