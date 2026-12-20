// Sync service tests: a mocked SearchConsole (records the dates each fetch is
// asked for and returns canned rows), a real Storage over a temp-file SQLite
// database, and fixture Registry/Sitemap/Config/CurrentSite layers. Covers the
// behaviours that matter: a first sync writes, an immediate re-sync is a
// snapshot no-op, a stale reconciliation window is re-fetched as a unit, and the
// three ways lastCheckedAt and lastSyncedAt move (or refuse to) together.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Database } from "bun:sqlite"
import { Effect, Exit, Layer, ManagedRuntime } from "effect"

import { Analytics } from "../analytics/analytics.ts"
import { AnalyticsError, type VisitsDays } from "../analytics/schema.ts"
import { Revenue } from "../revenue/revenue.ts"
import { Config } from "../config/config.ts"
import {
  type DailySnapshot,
  type DailyTotals,
  type GoogleAiTotals,
  type PageIndexInspection,
} from "../search-console/schema.ts"
import { SearchConsoleHttpError } from "../search-console/schema.ts"
import { SearchConsole } from "../search-console/search-console.ts"
import { Registry } from "../registry/registry.ts"
import { CurrentSite } from "../sites/current-site.ts"
import { DomainRating } from "../domain-rating/domain-rating.ts"
import { KeywordMetrics } from "../keyword-metrics/keyword-metrics.ts"
import { KeywordMetricsError } from "../keyword-metrics/schema.ts"
import { type Site } from "../sites/schema.ts"
import { Sitemap } from "../sitemap/sitemap.ts"
import { Storage } from "../storage/storage.ts"
import { Sync } from "./sync.ts"

// --- fixtures ---------------------------------------------------------------

const site: Site = {
  id: "test" as Site["id"],
  name: "Test",
  property: "sc-domain:example.com",
  origin: "https://example.com",
  sitemapUrl: "https://example.com/sitemap.xml",
  brandTerms: ["brandy"],
} satisfies Site

const iso = (date: Date) => date.toISOString().slice(0, 10)
const daysAgo = (n: number) => {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() - n)
  return iso(date)
}
// The finalization cutoff is today − 3 (see Storage.finalizationCutoff), so the
// reconciliation window is today−3 .. today−7 (newest first).
const reconWindow = [3, 4, 5, 6, 7].map(daysAgo)

const registryEntry = {
  cluster: "",
  keyword: "widget",
  targetUrl: "/widgets",
  intent: "",
  whyOpportunity: "",
  country: "",
  priority: "P1",
  publishedAt: "",
  baselineDate: "",
  status: "",
}

// An inventory-only page: tracked with a blank keyword, so it is inspected like
// any other page and aims at no Keyword. Here to hold the two apart — see the
// Indexed tally test below.
const inventoryEntry = { ...registryEntry, keyword: "", targetUrl: "/login" }

// --- mock SearchConsole that records the dates it is asked to fetch ---------

interface Recorder {
  snapshotFetches: Array<ReadonlyArray<string>>
  totalFetches: Array<ReadonlyArray<string>>
  googleAiFetches: Array<readonly [string, string]>
  inspectFetches: Array<ReadonlyArray<string>>
  visitFetches: Array<ReadonlyArray<string>>
  revenueFetches: Array<ReadonlyArray<string>>
  keywordCandidates: Array<ReadonlyArray<string>>
}

const searchConsoleMock = (recorder: Recorder) =>
  Layer.mock(SearchConsole.Service)({
    fetchSearchConsoleSnapshots: (dates) =>
      Effect.sync(() => {
        recorder.snapshotFetches.push(dates)
        return dates.map(
          (date): DailySnapshot => ({
            date,
            query: "widget",
            page: "https://example.com/widgets",
            device: "DESKTOP",
            country: "usa",
            clicks: 1,
            impressions: 10,
            ctr: 0.1,
            position: 5,
          }),
        )
      }),
    fetchDailyTotals: (dates) =>
      Effect.sync(() => {
        recorder.totalFetches.push(dates)
        return {
          site: dates.map((date) => ({
            date,
            clicks: 1,
            impressions: 10,
            ctr: 0.1,
            position: 5,
          })),
          pages: [],
        } satisfies DailyTotals
      }),
    // Google answers for the first day of the range only; the rest are empty.
    fetchGoogleAiTotals: (start, end) =>
      Effect.sync(() => {
        recorder.googleAiFetches.push([start, end])
        return {
          site: [{ date: start, clicks: 2, impressions: 30, ctr: 0.0667 }],
          pages: [
            {
              date: start,
              page: "https://example.com/widgets",
              clicks: 2,
              impressions: 30,
              ctr: 0.0667,
            },
          ],
        } satisfies GoogleAiTotals
      }),
    fetchPageIndexStatuses: (targetUrls) =>
      Effect.sync(() => {
        recorder.inspectFetches.push(targetUrls)
        return {
          inspections: targetUrls.map((targetUrl) => ({
            targetUrl,
            status: "indexed" as const,
            verdict: "PASS",
            coverageState: "Submitted and indexed",
          })),
          failed: 0,
        } satisfies PageIndexInspection
      }),
  })

// A SearchConsole whose very first fetch fails, so a whole sync run fails.
const failingSearchConsole = Layer.mock(SearchConsole.Service)({
  fetchSearchConsoleSnapshots: () =>
    Effect.fail(
      new SearchConsoleHttpError({
        message: "Google refused the request.",
        status: 503,
      }),
    ),
})

// --- mock Analytics: a ready "fake" provider that records the dates asked ---

const analyticsMock = (recorder: Recorder) =>
  Layer.mock(Analytics.Service)({
    status: () =>
      Effect.succeed({
        provider: "fake",
        siteId: "1",
        ready: true,
        reason: null,
      }),
    localDay: () =>
      Effect.succeed({ date: daysAgo(0), hour: 12, timeZone: "UTC" }),
    fetchHours: () =>
      Effect.succeed([{ hour: 9, pageviews: 3, visits: 2, visitors: 2 }]),
    liveEvents: () =>
      Effect.succeed({
        windowMinutes: 30,
        since: null,
        events: [],
        fetchedAt: "2026-01-01T00:00:00.000Z",
      }),
    fetchVisits: (dates) =>
      Effect.sync((): VisitsDays => {
        recorder.visitFetches.push(dates)
        return {
          site: dates.map((date) => ({
            date,
            pageviews: 20,
            visits: 10,
            visitors: 8,
          })),
          pages: dates.map((date) => ({
            date,
            page: "/widgets",
            pageviews: 12,
            visits: 6,
          })),
          events: dates.map((date) => ({ date, name: "purchase", count: 1 })),
          acquisition: dates.map((date) => ({
            date,
            dimension: "referrer" as const,
            value: "google.com",
            visits: 4,
          })),
        }
      }),
  })

// The default site sells nothing: status null, and a fetch would be a bug.
const noRevenueMock = Layer.mock(Revenue.Service)({
  status: () => Effect.succeed(null),
  localDay: () => Effect.succeed(null),
})

// A site that sells through a ready "fake" commerce provider, recording the
// dates asked and answering one order a day.
const revenueMock = (recorder: Recorder) =>
  Layer.mock(Revenue.Service)({
    status: () =>
      Effect.succeed({ provider: "fake", accountId: null, ready: true, reason: null }),
    localDay: () =>
      Effect.succeed({ date: daysAgo(0), hour: 12, timeZone: "UTC" }),
    fetchRevenue: (dates) =>
      Effect.sync(() => {
        recorder.revenueFetches.push(dates)
        return dates.map((date) => ({
          date,
          orders: 1,
          revenue: 1999,
          net: 1999,
          currency: "USD",
        }))
      }),
  })

// A site with no analytics configured: status null, and a fetch would be a bug.
const noAnalyticsMock = Layer.mock(Analytics.Service)({
  status: () => Effect.succeed(null),
  localDay: () => Effect.succeed(null),
})

// A configured provider that cannot be used at all — no key, a bad site id.
// `status` says why, and nothing is ever fetched.
const notReadyAnalyticsMock = Layer.mock(Analytics.Service)({
  status: () =>
    Effect.succeed({
      provider: "fake",
      siteId: "1",
      ready: false,
      reason: "no API key",
    }),
  localDay: () => Effect.succeed(null),
})

// A configured provider whose every fetch fails (a wrong key, a vendor outage).
const failingAnalyticsMock = Layer.mock(Analytics.Service)({
  status: () =>
    Effect.succeed({ provider: "fake", siteId: "1", ready: true, reason: null }),
  fetchVisits: () =>
    Effect.fail(new AnalyticsError({ message: "The provider refused the key." })),
})

const registryMock = Layer.mock(Registry.Service)({
  loadRegistry: () => Effect.succeed([registryEntry, inventoryEntry]),
})

const sitemapMock = Layer.mock(Sitemap.Service)({
  refreshSitemapPages: () => Effect.succeed([]),
})

// Domain Rating is a third-party read the sync forks and swallows, so a stub
// that yields nothing is enough: these tests assert the Search Console work,
// and a rating must never be able to change its outcome.
const domainRatingMock = Layer.mock(DomainRating.Service)({
  refresh: () => Effect.succeed(null),
})

// A site with no DataForSEO key behaves exactly like this: `refresh` reports
// that it did nothing. The recorder captures the candidates so the composition
// (Registry keywords plus non-brand Queries) can be asserted without a network.
const keywordMetricsMock = (recorder: Recorder) =>
  Layer.mock(KeywordMetrics.Service)({
    refresh: (candidates) =>
      Effect.sync(() => {
        recorder.keywordCandidates.push(candidates)
        return null
      }),
  })

const configMock = Layer.mock(Config.Service)({
  debugMode: () => Effect.succeed(false),
})

const currentSiteLayer = (dir: string, dbPath: string) =>
  Layer.succeed(CurrentSite.Service, {
    current: () => Effect.succeed(site),
    dataDirectory: () => Effect.succeed(dir),
    databasePath: () => Effect.succeed(dbPath),
    registryPath: () => Effect.succeed(join(dir, "keyword-registry.csv")),
    sitemapPath: () => Effect.succeed(join(dir, "sitemap.json")),
  } satisfies CurrentSite.Interface)

// --- harness ----------------------------------------------------------------

const makeRuntime = (
  dir: string,
  dbPath: string,
  recorder: Recorder,
  searchConsole: Layer.Layer<SearchConsole.Service> = searchConsoleMock(recorder),
  analytics: Layer.Layer<Analytics.Service> = analyticsMock(recorder),
  revenue: Layer.Layer<Revenue.Service> = noRevenueMock,
) => {
  const currentSite = currentSiteLayer(dir, dbPath)
  const deps = Layer.mergeAll(
    searchConsole,
    analytics,
    revenue,
    Storage.layer.pipe(Layer.provide(currentSite)),
    registryMock,
    sitemapMock,
    domainRatingMock,
    keywordMetricsMock(recorder),
    configMock,
    currentSite,
  )
  return ManagedRuntime.make(Sync.layer.pipe(Layer.provideMerge(deps)))
}

let dir: string
let dbPath: string
let recorder: Recorder
let runtime: ReturnType<typeof makeRuntime>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rp-sync-"))
  dbPath = join(dir, "search-console.sqlite")
  recorder = {
    snapshotFetches: [],
    totalFetches: [],
    googleAiFetches: [],
    inspectFetches: [],
    visitFetches: [],
    revenueFetches: [],
    keywordCandidates: [],
  }
  runtime = makeRuntime(dir, dbPath, recorder)
})

afterEach(async () => {
  await runtime.dispose()
  rmSync(dir, { recursive: true, force: true })
})

const run = <A, E>(effect: Effect.Effect<A, E, Sync.Service | Storage.Service>) =>
  runtime.runPromise(effect)

// --- tests ------------------------------------------------------------------

test("a first sync writes the tracked window to Storage", async () => {
  const summary = await run(Sync.use.syncSearchConsole())

  // The 28-day tracked window (today−30 .. today−3) is all missing → one fetch
  // of 28 dates, 28 rows persisted, 28 synced days recorded.
  expect(recorder.snapshotFetches).toHaveLength(1)
  expect(recorder.snapshotFetches[0]).toHaveLength(28)
  const summaryDb = await run(Storage.use.snapshotSummary())
  expect(summaryDb).toEqual({ rows: 28, dates: 28 })
  // Index statuses were inspected for every tracked page and saved — the
  // inventory-only page included: a page is inspected because it is tracked.
  expect(recorder.inspectFetches[0]).toEqual([
    "https://example.com/widgets",
    "https://example.com/login",
  ])
  expect(summary).toContain("Saved 28 Search Console rows across 28 finalized days")
})

test("a sync records the day's Indexed tally over its keyword targets", async () => {
  await run(Sync.use.syncSearchConsole())

  // Two pages were inspected and the stub called both indexed, and the tally
  // counts one: the inventory-only page aims at no Keyword, so Google's verdict
  // on it cannot move a reading about the plan.
  expect(await run(Storage.use.indexCoverageHistory())).toEqual([
    { date: expect.any(String), keywordTargets: 1, indexed: 1, notIndexed: 0 },
  ])

  // The second run inspects nothing (every status is fresh) and still records
  // the day: the reading is about the day, not about this run's calls — and the
  // day it already holds is replaced rather than doubled.
  await run(Sync.use.syncSearchConsole())
  expect(recorder.inspectFetches).toHaveLength(1)
  expect(await run(Storage.use.indexCoverageHistory())).toHaveLength(1)
})

test("keyword candidates are the Registry's plan plus this run's own Queries", async () => {
  await run(Sync.use.syncSearchConsole())

  // One offer per sync.
  expect(recorder.keywordCandidates).toHaveLength(1)
  // Candidates from two sources: the Registry keywords and the observed Query
  // ("widget"). The Registry keyword and the Query happen to be the same term
  // here, so the count is what proves both sources contributed — folding and
  // de-duplication are KeywordMetrics' job, and are tested there. The blank is
  // the inventory-only row, which KeywordMetrics drops rather than ask the
  // vendor about; Sync offers the plan as it stands.
  expect(recorder.keywordCandidates[0]).toEqual(["widget", "", "widget"])
})

test("keyword candidates are read after this run's rows are saved", async () => {
  // The Query can only be a candidate if the snapshot rows were already in the
  // ledger when the candidates were read. This is why the keyword-metrics call
  // runs in sequence at the end rather than forked at the start with the other
  // third-party reads: it is the one that depends on this run's own output.
  await run(Sync.use.syncSearchConsole())
  expect(recorder.keywordCandidates[0]).toContain("widget")

  // The second sync fetches nothing new, so the ledger it reads is the first
  // run's — and the Query is still there.
  await run(Sync.use.syncSearchConsole())
  expect(recorder.keywordCandidates[1]).toEqual(["widget", "", "widget"])
})

test("a failing keyword-metrics refresh does not fail the Search Console sync", async () => {
  // The same rule the visits and revenue reads follow: a third party that is
  // slow, rate-limited or holding a wrong key must not cost the sync its
  // Search Console work. Logged rather than swallowed, because an empty answer
  // and a wrong key look identical from the stored side.
  const failing = Layer.mock(KeywordMetrics.Service)({
    refresh: () =>
      Effect.fail(
        new KeywordMetricsError({ message: "DataForSEO rejected the API key." }),
      ),
  })
  const own = ManagedRuntime.make(
    Sync.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          searchConsoleMock(recorder),
          analyticsMock(recorder),
          noRevenueMock,
          Storage.layer.pipe(Layer.provide(currentSiteLayer(dir, dbPath))),
          registryMock,
          sitemapMock,
          domainRatingMock,
          failing,
          configMock,
          currentSiteLayer(dir, dbPath),
        ),
      ),
    ),
  )

  try {
    const summary = await own.runPromise(Sync.use.syncSearchConsole())
    expect(summary).toContain("Saved 28 Search Console rows")
    // A failed refresh contributes no sentence of its own.
    expect(summary).not.toContain("Keyword metrics:")
  } finally {
    await own.dispose()
  }
})

test("an immediate re-sync fetches no new snapshots (idempotent)", async () => {
  await run(Sync.use.syncSearchConsole())
  const rowsAfterFirst = (await run(Storage.use.snapshotSummary())).rows

  await run(Sync.use.syncSearchConsole())

  // Every tracked day is present and fresh (< 6h), so no snapshot fetch fires
  // on the second run and the ledger is unchanged.
  expect(recorder.snapshotFetches).toHaveLength(1)
  expect((await run(Storage.use.snapshotSummary())).rows).toBe(rowsAfterFirst)
  // Index statuses are fresh (< 24h) too, so no second inspection.
  expect(recorder.inspectFetches).toHaveLength(1)
})

test("a stale reconciliation window is re-fetched as a unit", async () => {
  await run(Sync.use.syncSearchConsole())
  expect(recorder.snapshotFetches).toHaveLength(1)

  // Age every synced day past the 6h reconciliation TTL. The days are still
  // present (not missing), so only the reconciliation window should re-fetch.
  const db = new Database(dbPath)
  db.run("update synced_day set fetched_at = datetime('now', '-10 hours')")
  db.close()

  await run(Sync.use.syncSearchConsole())

  // Exactly the newest-5-days window, fetched as one call.
  expect(recorder.snapshotFetches).toHaveLength(2)
  expect([...recorder.snapshotFetches[1]!].sort()).toEqual([...reconWindow].sort())
})

// --- visits: the analytics provider rides along on the sync -----------------

test("a first sync fetches the last 28 whole days of visits and saves them", async () => {
  const summary = await run(Sync.use.syncSearchConsole())

  // One fetch of 28 dates ending yesterday: visits have no finalization lag.
  expect(recorder.visitFetches).toHaveLength(1)
  const asked = [...recorder.visitFetches[0]!].sort()
  expect(asked).toHaveLength(28)
  expect(asked.at(-1)).toBe(daysAgo(1))
  expect(asked[0]).toBe(daysAgo(28))
  const stored = await run(Storage.use.visitsSummary())
  expect(stored).toEqual({
    days: 28,
    firstDate: daysAgo(28),
    lastDate: daysAgo(1),
    source: "fake",
  })
  expect(summary).toContain("Visits: 28 days from fake.")
})

test("an immediate re-sync fetches no visits, then re-fetches only the stale two days", async () => {
  await run(Sync.use.syncSearchConsole())
  await run(Sync.use.syncSearchConsole())
  // Every day is present and fresh, so the second run asks for nothing.
  expect(recorder.visitFetches).toHaveLength(1)

  // Age every fetched day past the TTL: only the two-day reconcile window
  // should go back to the provider, as one call.
  const db = new Database(dbPath)
  db.run("update analytics_synced_day set fetched_at = datetime('now', '-10 hours')")
  db.close()
  await run(Sync.use.syncSearchConsole())

  expect(recorder.visitFetches).toHaveLength(2)
  expect([...recorder.visitFetches[1]!].sort()).toEqual([daysAgo(2), daysAgo(1)])
})

test("the today sync writes today's rows and hours, and the daily sync leaves them alone", async () => {
  const summary = await run(Sync.use.syncToday())
  expect(summary).toContain(`Today (${daysAgo(0)} UTC) from fake`)
  expect(recorder.visitFetches).toEqual([[daysAgo(0)]])

  const day = await run(Storage.use.visitsOfDay(daysAgo(0)))
  expect(day.site).toEqual([{ date: daysAgo(0), pageviews: 20, visits: 10, visitors: 8 }])
  expect(day.events).toEqual([{ date: daysAgo(0), name: "purchase", count: 1 }])
  expect(await run(Storage.use.hoursOfDay(daysAgo(0)))).toEqual([
    { hour: 9, pageviews: 3, visits: 2, visitors: 2 },
  ])
  expect(await run(Storage.use.visitsSyncedAt(daysAgo(0)))).not.toBeNull()

  // The daily sync still stops at yesterday: it asks for its 28 days and never
  // for today, which the today sync owns until the day is over.
  await run(Sync.use.syncSearchConsole())
  const asked = recorder.visitFetches[1]!
  expect(asked).not.toContain(daysAgo(0))
  expect(asked.at(-1)).toBe(daysAgo(1))
})

test("a selling site fetches a year of revenue on the first run, then only what is stale", async () => {
  const selling = makeRuntime(dir, dbPath, recorder, searchConsoleMock(recorder), analyticsMock(recorder), revenueMock(recorder))
  try {
    const summary = await selling.runPromise(Sync.use.syncSearchConsole())
    expect(summary).toContain("Revenue: 365 days from fake.")
    const asked = recorder.revenueFetches[0]!
    expect(asked).toHaveLength(365)
    expect(asked.at(-1)).toBe(daysAgo(1))
    expect(asked).not.toContain(daysAgo(0))
    expect((await selling.runPromise(Storage.use.revenueSummary())).days).toBe(365)

    // Everything is fresh, so the second run asks for nothing.
    const again = await selling.runPromise(Sync.use.syncSearchConsole())
    expect(again).toContain("Revenue: 0 days from fake.")
    expect(recorder.revenueFetches).toHaveLength(1)

    // The today sync writes today's sales beside today's visits.
    const today = await selling.runPromise(Sync.use.syncToday())
    expect(today).toContain("1 orders, 1999 USD revenue")
    expect(recorder.revenueFetches[1]).toEqual([daysAgo(0)])
    const rows = await selling.runPromise(Storage.use.revenueDays(daysAgo(0), daysAgo(0)))
    expect(rows).toEqual([{ date: daysAgo(0), orders: 1, revenue: 1999, net: 1999, currency: "USD" }])
  } finally {
    await selling.dispose()
  }
})

test("a site without analytics has no today to sync", async () => {
  const quiet = makeRuntime(dir, dbPath, recorder, searchConsoleMock(recorder), noAnalyticsMock)
  try {
    expect(await quiet.runPromise(Sync.use.syncToday())).toBeNull()
    expect(recorder.visitFetches).toHaveLength(0)
  } finally {
    await quiet.dispose()
  }
})

test("a site without analytics fetches no visits and stamps nothing", async () => {
  const quiet = makeRuntime(dir, dbPath, recorder, searchConsoleMock(recorder), noAnalyticsMock)
  try {
    const summary = await quiet.runPromise(Sync.use.syncSearchConsole())
    expect(recorder.visitFetches).toHaveLength(0)
    expect(summary).not.toContain("Visits:")
    const stored = await quiet.runPromise(Storage.use.visitsSummary())
    expect(stored.days).toBe(0)
  } finally {
    await quiet.dispose()
  }
})

test("a failing analytics provider does not fail the Search Console sync", async () => {
  const broken = makeRuntime(dir, dbPath, recorder, searchConsoleMock(recorder), failingAnalyticsMock)
  try {
    const summary = await broken.runPromise(Sync.use.syncSearchConsole())
    // The Search Console work landed and the run stamped itself as complete…
    expect(summary).toContain("Saved 28 Search Console rows")
    expect(await broken.runPromise(Storage.use.latestCheckedAt())).not.toBeNull()
    // …while the visits side reports nothing rather than a wrong number.
    expect(summary).not.toContain("Visits:")
    expect((await broken.runPromise(Storage.use.visitsSummary())).days).toBe(0)
  } finally {
    await broken.dispose()
  }
})

// --- Google AI --------------------------------------------------------------

test("Google AI is fetched as one range, and an empty day is not asked for again", async () => {
  const summary = await run(Sync.use.syncSearchConsole())

  // The tracked window's first day through the newest daily-totals day.
  expect(recorder.googleAiFetches).toEqual([[daysAgo(30), daysAgo(1)]])
  expect(summary).toContain("Google AI totals for 30 days;")
  const days = await run(Storage.use.googleAiDays(daysAgo(30)))
  expect(days).toHaveLength(30)
  expect(days[0]).toEqual({
    date: daysAgo(30),
    clicks: 2,
    impressions: 30,
    ctr: 0.0667,
  })
  expect(days[10]).toEqual({ date: daysAgo(20), clicks: 0, impressions: 0, ctr: 0 })

  // Every day is stored now, the empty ones as zeros, so the second run asks
  // only for the reconcile and provisional tail.
  await run(Sync.use.syncSearchConsole())
  expect(recorder.googleAiFetches).toEqual([
    [daysAgo(30), daysAgo(1)],
    [daysAgo(7), daysAgo(1)],
  ])
})

test("Google AI is never asked for days before Search Console has it", async () => {
  // A site tracked since January.
  await run(
    Storage.use.saveSnapshots([
      {
        date: "2026-01-01",
        query: "widget",
        page: "https://example.com/widgets",
        device: "DESKTOP",
        country: "usa",
        clicks: 1,
        impressions: 10,
        ctr: 0.1,
        position: 5,
      },
    ]),
  )

  await run(Sync.use.syncSearchConsole())

  expect(recorder.googleAiFetches).toEqual([["2026-05-18", daysAgo(1)]])
})

test("a failing Google AI fetch does not fail the Search Console sync", async () => {
  const failingGoogleAi = Layer.mock(SearchConsole.Service)({
    fetchSearchConsoleSnapshots: () => Effect.succeed([]),
    fetchDailyTotals: () => Effect.succeed({ site: [], pages: [] }),
    fetchPageIndexStatuses: () => Effect.succeed({ inspections: [], failed: 0 }),
    fetchGoogleAiTotals: () =>
      Effect.fail(
        new SearchConsoleHttpError({
          message: "Search Console rejected the scope.",
          status: 400,
        }),
      ),
  })
  const own = makeRuntime(dir, dbPath, recorder, failingGoogleAi)
  try {
    const summary = await own.runPromise(Sync.use.syncSearchConsole())
    expect(summary).toContain("daily totals for 30 days;")
    expect(summary).not.toContain("Google AI")
    expect(await own.runPromise(Storage.use.latestCheckedAt())).not.toBeNull()
    expect(await own.runPromise(Storage.use.googleAiDays("2026-01-01"))).toEqual([])
  } finally {
    await own.dispose()
  }
})

// --- lastCheckedAt: "it ran" recorded apart from "the data changed" ----------

// Backdate an instant to a fixed, obviously-old value so a test can tell "moved"
// from "did not move" without racing SQLite's one-second timestamp resolution.
const backdated = "2024-01-01 00:00:00"
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const backdate = (target: "sync_run" | "both") => {
  const db = new Database(dbPath)
  if (target === "both")
    db.run("update synced_day set fetched_at = '" + backdated + "'")
  db.run("update sync_run set checked_at = '" + backdated + "'")
  db.close()
}

test("a sync that fetches nothing still advances lastCheckedAt", async () => {
  await run(Sync.use.syncSearchConsole())
  // Age only the check stamp. Every synced day stays fresh, so this second run
  // finds nothing missing and nothing stale — the exact case that used to leave
  // no trace anywhere, and so read from outside as a feature that never ran.
  backdate("sync_run")

  await run(Sync.use.syncSearchConsole())

  expect(recorder.snapshotFetches).toHaveLength(1)
  const checkedAt = await run(Storage.use.latestCheckedAt())
  expect(checkedAt).toMatch(ISO_INSTANT)
  expect(checkedAt).not.toBe("2024-01-01T00:00:00Z")
  // The data did not change, so lastSyncedAt must not claim it did: it still
  // reports the first run's write, untouched by this one.
  expect(await run(Storage.use.latestSyncedAt())).toMatch(ISO_INSTANT)
})

test("a sync that fetches something advances both instants", async () => {
  await run(Sync.use.syncSearchConsole())
  // Age both. The reconciliation window is now stale, so this run does fetch.
  backdate("both")

  await run(Sync.use.syncSearchConsole())

  expect(recorder.snapshotFetches).toHaveLength(2)
  const syncedAt = await run(Storage.use.latestSyncedAt())
  const checkedAt = await run(Storage.use.latestCheckedAt())
  expect(syncedAt).toMatch(ISO_INSTANT)
  expect(checkedAt).toMatch(ISO_INSTANT)
  expect(syncedAt).not.toBe("2024-01-01T00:00:00Z")
  expect(checkedAt).not.toBe("2024-01-01T00:00:00Z")
})

test("a failed sync advances neither instant", async () => {
  const failing = makeRuntime(dir, dbPath, recorder, failingSearchConsole)
  try {
    const exit = await failing.runPromiseExit(Sync.use.syncSearchConsole())
    expect(Exit.isFailure(exit)).toBe(true)

    // Nothing was fetched and nothing was stamped, so a client reading status
    // sees both fields null. "Never checked" is the honest answer; the reason
    // the run failed goes to the error log, not into the ledger.
    expect(await failing.runPromise(Storage.use.latestSyncedAt())).toBeNull()
    expect(await failing.runPromise(Storage.use.latestCheckedAt())).toBeNull()
  } finally {
    await failing.dispose()
  }
})

// --- the visits backfill ----------------------------------------------------

test("the visits backfill reaches back past the ledger's first day", async () => {
  // The daily sync starts the series at its first run and only grows it
  // forward — `syncVisits` takes its range start from the ledger itself — so a
  // backfill is the only way the earlier days ever arrive.
  await run(Sync.use.syncSearchConsole())
  expect((await run(Storage.use.visitsSummary())).firstDate).toBe(daysAgo(28))

  const summary = await run(Sync.use.backfillVisits(3))
  expect(summary).toContain("91 days of visits from fake")

  const after = await run(Storage.use.visitsSummary())
  expect(after.firstDate).toBe(daysAgo(91))
  expect(after.lastDate).toBe(daysAgo(1))
  expect(after.days).toBe(91)

  // 91 days go to the provider in chunks of 30, one chunk at a time, on top of
  // the daily sync's single 28-day call.
  expect(recorder.visitFetches).toHaveLength(5)
  expect(recorder.visitFetches.slice(1).map((dates) => dates.length)).toEqual([
    30, 30, 30, 1,
  ])
})

test("the visits backfill re-fetches days the ledger already holds, zeros included", async () => {
  await run(Sync.use.syncSearchConsole())

  // A day the provider had nothing for is stored as zeros, not left absent, so
  // it never counts as missing and the daily sync will not look at it again.
  // Repairing exactly that day is what the backfill is for, so it asks for its
  // whole range rather than only the gaps.
  const db = new Database(dbPath)
  db.run(
    `update analytics_site_daily set pageviews = 0, visits = 0, visitors = 0 where date = '${daysAgo(5)}'`,
  )
  db.run(`delete from analytics_page_daily where date = '${daysAgo(5)}'`)
  db.close()
  expect((await run(Storage.use.visitsOfDay(daysAgo(5)))).site[0]).toMatchObject({
    visits: 0,
  })

  await run(Sync.use.backfillVisits(1))

  const repaired = await run(Storage.use.visitsOfDay(daysAgo(5)))
  expect(repaired.site[0]).toMatchObject({ pageviews: 20, visits: 10, visitors: 8 })
  expect(repaired.pages).toHaveLength(1)
})

test("a site without analytics says so rather than failing the backfill", async () => {
  const quiet = makeRuntime(dir, dbPath, recorder, searchConsoleMock(recorder), noAnalyticsMock)
  try {
    expect(await quiet.runPromise(Sync.use.backfillVisits(6))).toContain(
      "no analytics provider",
    )
    expect(recorder.visitFetches).toHaveLength(0)
  } finally {
    await quiet.dispose()
  }
})

test("a provider that is not ready fails the backfill with its reason", async () => {
  // The daily sync forks the visits refresh and swallows this, so a bad key
  // cannot cost a site its Search Console run. A backfill was asked for on its
  // own, so its caller is owed the reason instead of an empty success.
  const broken = makeRuntime(dir, dbPath, recorder, searchConsoleMock(recorder), notReadyAnalyticsMock)
  try {
    const exit = await broken.runPromiseExit(Sync.use.backfillVisits(1))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(JSON.stringify(exit)).toContain("no API key")
    expect(recorder.visitFetches).toHaveLength(0)
  } finally {
    await broken.dispose()
  }
})
