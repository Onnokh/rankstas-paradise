// MCP surface adapter over the domain runtime — the agent-native equivalent of
// the HTTP API. Every tool is a thin wrapper: decode its args, resolve the
// active site from the required `site` arg, run the matching `Reports` effect,
// and return the report DTO as pretty-JSON text. No business logic lives here;
// the domain `Reports` service stays the single source (ported from the legacy
// src/mcp.ts).
//
// This module is wired to a *runtime seam*, not the root runtime: `buildMcpServer`
// (and `mcpHandler`) take a `run` function that executes an effect against a
// `ManagedRuntime`. Tests inject a test runtime over a mock `Reports`; PLO-276
// injects the real application runtime. Reads SKIP warm-on-read (that is Jobs'
// concern, PLO-273) — they just run the read.
//
// The Market tools are the exception, and they have a second seam of their own:
// a Site setting is not site-scoped work, so it cannot run inside the runtime
// the setting is about. See `MarketTool`.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { Effect, Schema } from "effect"
import { z } from "zod"

import { Config } from "@rp/domain/config/config"
import { KeywordDiscovery } from "@rp/domain/keyword-discovery/keyword-discovery"
import type {
  KeywordDiscoveryError,
} from "@rp/domain/keyword-discovery/schema"
import { KeywordMetrics } from "@rp/domain/keyword-metrics/keyword-metrics"
import { Market } from "@rp/domain/keyword-metrics/market"
import { UnservedMarketError } from "@rp/domain/keyword-metrics/schema"
import type {
  KeywordMetricsError,
  MarketSetResult,
  MarketSettings,
} from "@rp/domain/keyword-metrics/schema"
import { Registry } from "@rp/domain/registry/registry"
import type { RegistryError } from "@rp/domain/registry/schema"
import { RegistryPatch } from "@rp/domain/registry/schema"
import { Reports } from "@rp/domain/reports/reports"
import type { ReportsError } from "@rp/domain/reports/schema"
import {
  LogAddInput,
  QueriesOptions,
  RegistryAddInput,
} from "@rp/domain/reports/schema"
import { CurrentSite } from "@rp/domain/sites/current-site"
import { SiteId } from "@rp/domain/sites/schema"
import type { UnknownSiteError } from "@rp/domain/sites/schema"
import { Sites } from "@rp/domain/sites/sites"

// The runtime seam. `buildMcpServer`/`mcpHandler` never build the root runtime;
// they run every tool effect through this. A tool effect requires the domain
// services the application runtime provides (`Reports` plus `Sites`/`Config`,
// which `CurrentSite.layerFor` needs to resolve the site) and has already had
// its domain errors caught, so its error channel is `never`.
//
// `run` also receives the tool's target `site`. Site-scoped services resolve
// `CurrentSite.current()` at layer construction, so they must be built PER SITE;
// the seam surfaces the site (it is site-agnostic otherwise) so PLO-276 can route
// each call to the matching per-site runtime rather than a single global one.
// PLO-276 wires this as `(site, effect) => perSiteRuntime(site).runPromise(effect)`;
// tests pass `(_site, effect) => testRuntime.runPromise(effect)` over a mock `Reports`.
export type McpRuntimeContext =
  | Reports.Service
  | KeywordDiscovery.Service
  // `keywords_refresh` composes the two: the Registry names the planned
  // Keywords, KeywordMetrics asks the vendor about them.
  | KeywordMetrics.Service
  | Registry.Service
  | Sites.Service
  | Config.Service
export type RunTool = <A>(
  site: SiteId,
  effect: Effect.Effect<A, never, McpRuntimeContext>,
) => Promise<A>

// The Site-settings seam, beside the runtime one above.
//
// A Market read and a Market write both live outside every per-site runtime,
// so they arrive as promises rather than as effects, and for two separate
// reasons. The read needs the *stored* entry: a resolved Site has the default
// Market filled in already, so it cannot say whether anybody chose one. The
// write has to drop the Site's cached runtime, which is the mount's business —
// the runtime cannot retire itself.
//
// `mcp-mount.ts` implements this over the same ServerContext the HTTP settings
// route writes through, so the two surfaces cannot disagree about what a
// settings write does.
export interface MarketTool {
  readonly read: (site: SiteId, search?: string) => Promise<MarketSettings>
  // The pair is already checked against the Market table when it arrives here;
  // see `market_set` below.
  readonly set: (
    site: SiteId,
    market: { readonly locationCode: number; readonly languageCode: string },
  ) => Promise<MarketSetResult>
}

// The DTO rendered as compact JSON text — the same document the HTTP API
// returns. Compact, not pretty: these documents land in an agent's context
// window, where indentation only doubles the size.
const asReport = (payload: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(payload) }],
})

// A domain tagged error rendered as a structured MCP error result (not a crash).
const errorResult = (
  cause:
    | ReportsError
    | UnknownSiteError
    | KeywordDiscoveryError
    | KeywordMetricsError
    | RegistryError
    | UnservedMarketError,
): CallToolResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify(
        {
          error: cause._tag,
          // An UnservedMarketError carries no `message` — it carries the pair
          // DataForSEO will not answer for, and the reason. Naming the pair is
          // the whole use of it: the fix is a different Market, not a retry.
          message:
            cause._tag === "UnservedMarketError"
              ? `${cause.reason} (location ${cause.locationCode}, language ${cause.languageCode})`
              : cause.message,
        },
        null,
        2,
      ),
    },
  ],
  isError: true,
})

// A rejected settings call rendered the same way. The seam is a promise, not an
// effect, so a domain failure arrives as a rejection and its tag has to be read
// off the value. An untagged rejection is a bug rather than a domain outcome, so
// it keeps its own text instead of being dressed up as one.
const rejection = (cause: unknown): CallToolResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify(
        {
          error: (cause as { _tag?: string } | null)?._tag ?? "Error",
          message: cause instanceof Error ? cause.message : String(cause),
        },
        null,
        2,
      ),
    },
  ],
  isError: true,
})

// Decode the required `site` arg into a branded SiteId at the boundary.
const toSiteId = (site: string): SiteId => Schema.decodeUnknownSync(SiteId)(site)

// Run a `Reports` effect scoped to a site: shape the DTO as a report, bind the
// active site for the scope via `CurrentSite.layerFor`, and map the domain
// tagged errors (`ReportsError`, `UnknownSiteError`) to a structured MCP error
// result. The result requires only the runtime seam's context and cannot fail.
const scoped = <A>(
  effect: Effect.Effect<A, ReportsError, Reports.Service>,
  siteId: SiteId,
): Effect.Effect<CallToolResult, never, McpRuntimeContext> =>
  effect.pipe(
    Effect.map(asReport),
    Effect.provide(CurrentSite.layerFor(siteId)),
    Effect.catchTags({
      ReportsError: (cause) => Effect.succeed(errorResult(cause)),
      UnknownSiteError: (cause) => Effect.succeed(errorResult(cause)),
    }),
  )

// The discovery twin of `scoped`. Its own helper because the errors are
// different ones and because the service is not Reports: a discovery run writes
// and spends, so it cannot sit behind a report read.
const scopedDiscovery = <A>(
  effect: Effect.Effect<
    A,
    KeywordDiscoveryError | UnservedMarketError,
    KeywordDiscovery.Service
  >,
  siteId: SiteId,
): Effect.Effect<CallToolResult, never, McpRuntimeContext> =>
  effect.pipe(
    Effect.map(asReport),
    Effect.provide(CurrentSite.layerFor(siteId)),
    Effect.catchTags({
      KeywordDiscoveryError: (cause) => Effect.succeed(errorResult(cause)),
      UnservedMarketError: (cause) => Effect.succeed(errorResult(cause)),
      UnknownSiteError: (cause) => Effect.succeed(errorResult(cause)),
    }),
  )

// The metrics twin of the two helpers above. Its own because it spends money
// against a third party like discovery does, and because a Registry read can
// fail on its way to the vendor call.
const scopedMetrics = <A>(
  effect: Effect.Effect<
    A,
    KeywordMetricsError | UnservedMarketError | RegistryError,
    KeywordMetrics.Service | Registry.Service | CurrentSite.Service
  >,
  siteId: SiteId,
): Effect.Effect<CallToolResult, never, McpRuntimeContext> =>
  effect.pipe(
    Effect.map(asReport),
    Effect.provide(CurrentSite.layerFor(siteId)),
    Effect.catchTags({
      KeywordMetricsError: (cause) => Effect.succeed(errorResult(cause)),
      UnservedMarketError: (cause) => Effect.succeed(errorResult(cause)),
      RegistryError: (cause) => Effect.succeed(errorResult(cause)),
      UnknownSiteError: (cause) => Effect.succeed(errorResult(cause)),
    }),
  )

const site = z
  .string()
  .describe("Site id to scope the query to (from the configured catalog).")

// Build a fresh, stateless MCP server exposing the report tools over `run`. Name
// and version match the legacy server for a behaviour-preserving port.
export const buildMcpServer = (run: RunTool, market: MarketTool): McpServer => {
  const server = new McpServer({ name: "rankstas-paradise", version: "1.0.0" })

  // --- reads ---

  server.registerTool(
    "status",
    {
      // The tool has no output schema of its own — it returns the shared
      // StatusReport DTO, the same document GET /api/status serves. The two
      // freshness instants are named here because an agent reads only this
      // description before deciding whether the data it is about to reason over
      // is current, and reading either one alone leads it to the wrong verdict.
      description:
        "Data range, row counts, and registry/sitemap coverage for the site. " +
        "data.lastSyncedAt is when the site's data last CHANGED; " +
        "data.lastCheckedAt is when Ranksta last ASKED Google. A lastCheckedAt " +
        "newer than lastSyncedAt means the sync ran and Google had nothing new. " +
        "analytics names the site's web-analytics provider and how many days of " +
        "visits are stored (null when the site has none); ready=false with a " +
        "reason means visits cannot be fetched.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.statusReport(), id))
    },
  )

  server.registerTool(
    "pages",
    {
      description:
        "Per-page metrics for the current and previous window, with verdicts and signals. " +
        "visits (pageviews and visits from the site's analytics provider, same windows) " +
        "is present when the site has one; beside trueTotals.clicks it says how much of " +
        "a page's traffic is organic search. googleAi (clicks, impressions, ctr, same " +
        "windows) is the AI Overviews + AI Mode part of trueTotals; it has no queries " +
        "or position, and is null when the page has none.",
      inputSchema: {
        site,
        window: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Window length in days (default 28)."),
      },
    },
    async ({ site, window }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.pagesReport(window ?? 28), id))
    },
  )

  server.registerTool(
    "page",
    {
      description:
        "Full report for one page: daily series, top queries, plan, baseline, action log, " +
        "visits from the site's analytics provider when it has one, and googleAi " +
        "(AI Overviews + AI Mode, inside trueTotals) as on the pages tool.",
      inputSchema: {
        site,
        path: z.string().describe('Page path starting with "/", e.g. "/pricing".'),
      },
    },
    async ({ site, path }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.pageReport(path), id))
    },
  )

  server.registerTool(
    "queries",
    {
      description:
        "Top search queries, optionally scoped to a page, with brand and mapping flags. " +
        "Each row carries `demand` when DataForSEO has an answer for it: search volume, " +
        "difficulty (0-100), cost per click, competition and intent, in the `market` the " +
        "response names. An absent `demand` means no answer is stored, not that the query " +
        "has no demand; a null `searchVolume` means the term is too rare for the vendor to " +
        "report. Brand and operator queries never carry one — they are never asked about.",
      inputSchema: {
        site,
        page: z.string().optional().describe("Page path to scope queries to."),
        window: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Window length in days (default 28)."),
        minImpressions: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Drop queries below this impression count."),
        includeBrand: z
          .boolean()
          .optional()
          .describe("Include brand queries (default false)."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of query rows (default 50)."),
      },
    },
    async ({ site, page, window, minImpressions, includeBrand, limit }) => {
      const options = Schema.decodeUnknownSync(QueriesOptions)({
        page,
        windowDays: window,
        minImpressions,
        includeBrand,
        limit,
      })
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.queriesReport(options), id))
    },
  )

  server.registerTool(
    "opportunities",
    {
      description:
        "The opportunity digest signals (striking-distance, ctr, new-demand, cannibalization), " +
        "strongest first. Returns the top `limit` signals; `totalSignals` reports how many " +
        "matched. `score` ranks striking-distance, new-demand and cannibalization by search " +
        "volume when it is known, because impressions at position 18 are structurally tiny " +
        "and would bury the biggest prizes; ctr stays impression-weighted, since it measures " +
        "clicks lost on appearances the site already has. Each signal carries `demand` when " +
        "an answer is stored. `difficulty` is reported and never scored — weigh it against " +
        "the site's Domain Rating from `status` before acting on a high-volume signal.",
      inputSchema: {
        site,
        kind: z.string().optional().describe("Filter to one signal kind."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of signals (default 50)."),
      },
    },
    async ({ site, kind, limit }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.opportunitiesReport(kind, limit ?? 50), id))
    },
  )

  server.registerTool(
    "registry",
    {
      description:
        "The keyword registry: every target URL with its phase, plan, and progress, " +
        "plus visits from the analytics provider over the same 28 days (null " +
        "without a provider). Each planned keyword carries `demand` when DataForSEO has " +
        "an answer for it — search volume, difficulty, cost per click, competition and " +
        "intent, in the `market` the response names. This is what makes the plan " +
        "checkable: a keyword with no demand behind it is a page nobody will find, " +
        "whatever its priority says.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.registryList(), id))
    },
  )

  server.registerTool(
    "registry_health",
    {
      description:
        "The keyword registry judged on demand: which planned keywords have searches " +
        "behind them and which do not. Every keyword carries a `verdict` — " +
        '"has-demand", "no-demand" (the vendor measured zero), "unreported" (the vendor ' +
        'has no volume because the term is too rare to report), or "unmeasured" (nobody ' +
        "has asked yet, so it says nothing about the keyword). Keywords with demand come " +
        "first, strongest first; `totals.monthlyVolume` sums their searches, which is the " +
        "size of the addressable market and NOT a traffic forecast. `difficultyGap` is " +
        "the keyword's difficulty minus the site's Domain Rating, positive meaning the " +
        "keyword scores harder than the site rates — a rough guide from two different " +
        "vendors' scales, deliberately reported as a number and never as a verdict. Use " +
        "this to check an existing plan; use `opportunities` to find what is missing " +
        "from it.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.registryHealth(), id))
    },
  )

  server.registerTool(
    "log",
    {
      description: "The action log, site-wide or for one path, newest first.",
      inputSchema: {
        site,
        path: z.string().optional().describe("Restrict to a single page path."),
      },
    },
    async ({ site, path }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.logList(path), id))
    },
  )

  server.registerTool(
    "history",
    {
      description:
        "Daily true site totals (clicks, impressions, ctr, position) for the last N days. " +
        "Each day also carries visits (pageviews, visits, visitors) from the site's " +
        "analytics provider, or null when it has none, and googleAi (clicks, " +
        "impressions from AI Overviews + AI Mode, counted inside the day's totals), " +
        "or null before 2026-05-18 or when not synced.",
      inputSchema: {
        site,
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Number of days (default 28)."),
      },
    },
    async ({ site, limit }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.historyReport(limit ?? 28), id))
    },
  )

  server.registerTool(
    "events",
    {
      description:
        "The site's custom events (purchase, download_shader, …) from its analytics " +
        "provider over the last N days against the N days before, strongest first, " +
        "each with current, previous and delta. Empty when the site has no provider " +
        "or nothing is synced yet.",
      inputSchema: {
        site,
        window: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Window length in days (default 28)."),
      },
    },
    async ({ site, window }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.eventsReport(window ?? 28), id))
    },
  )

  server.registerTool(
    "acquisition",
    {
      description:
        "Where the site's visits came from, from its analytics provider, over the " +
        "last N days against the N days before: one row per referrer host " +
        "(dimension \"referrer\", www stripped), per channel (\"channel\": the " +
        "provider's own grouping — Direct, Organic Search, Organic Social, Referral, " +
        "…) and per UTM tag (\"utm_source\", \"utm_medium\", \"utm_campaign\"), each " +
        "with current, previous and delta visits, strongest first within its " +
        "dimension and capped at `limit` rows per dimension. A direct visit has no " +
        "referrer row and an untagged link no UTM row; Direct is a channel. Empty " +
        "when the site has no provider or nothing is synced yet.",
      inputSchema: {
        site,
        window: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Window length in days (default 28)."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Rows per dimension (default 50)."),
      },
    },
    async ({ site, window, limit }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.acquisitionReport(window ?? 28, limit ?? 50), id))
    },
  )

  server.registerTool(
    "revenue",
    {
      description:
        "The site's sales from its commerce provider (Polar, …) over the last N " +
        "whole days against the N days before, from the ledger: one row per day " +
        "(orders, revenue, net after refunds; amounts in the currency's minor " +
        "unit, so cents), plus current, previous and delta totals. revenue (the " +
        "status) is null when the site has no commerce provider; ready false with " +
        "a reason means one is configured but cannot be read.",
      inputSchema: {
        site,
        window: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Window length in days (default 28)."),
      },
    },
    async ({ site, window }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.revenueReport(window ?? 28), id))
    },
  )

  server.registerTool(
    "today",
    {
      description:
        "Today so far in the site's time zone, from the ledger: totals (pageviews, " +
        "visits, visitors), 24 hourly rows, pages and events, plus sales (orders, " +
        "revenue, net in the currency's minor unit) from the commerce provider. " +
        "Both halves are re-fetched every few minutes (each syncedAt says when), " +
        "and this is the ONLY report that carries the day in progress: history, " +
        "events and revenue all end on the last whole day, so a sale made today " +
        "shows up here and in none of them. today is null when the site has no " +
        "analytics provider and sales is null when it has no commerce provider; " +
        "ready false with a reason on either status means that provider cannot be " +
        "read, and its half stays at its last synced state.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.todayReport(), id))
    },
  )

  server.registerTool(
    "live",
    {
      description:
        "Visitors active on the site in the last 30 minutes, from its analytics " +
        "provider, with live.online (the last 5 minutes: the people on the site " +
        "right now) and live.series: one count per minute, oldest first. The one " +
        "read that asks the provider (answers are memoised for 30 seconds). live is " +
        "null when the site has no provider; analytics.ready false with a reason " +
        "means the provider is configured but cannot be read.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.liveReport(), id))
    },
  )

  server.registerTool(
    "live-events",
    {
      description:
        "What visitors did on the site in the last 30 minutes, newest first, from " +
        "its analytics provider: one row per pageview or event with the page, the " +
        "event name and properties, and the visitor's country, browser, OS and " +
        "device. events.visitors is what the provider knows about those people " +
        "over their whole history, joined to a row by its visitor token: visits " +
        "is their all-time count (1 is a first-time visitor, more is a returning " +
        "one) and firstSeen when they were first seen. It is empty when the " +
        "provider cannot say, and a visitor is a device fingerprint, not a " +
        "person. events is null when the site has no provider; analytics.ready " +
        "false with a reason means the provider is configured but cannot be read. " +
        "Answers are memoised for 5 seconds, the visitor histories for a minute.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.liveEventsReport(), id))
    },
  )

  // --- the Market: the country and language every demand number is in ---

  server.registerTool(
    "market",
    {
      // The one description on this surface that has to explain a *silent*
      // failure. Every other read either has the data or says it has none;
      // this one guards a setting whose wrong value produces a full report of
      // numbers that describe another country. So the description names the
      // default, names the symptom to look for, and gives the case that found
      // the gap — an agent that has never seen this trap will not go looking
      // for it on its own.
      description:
        "The site's Market — the DataForSEO country and language every `demand` " +
        "number in `registry_health`, `registry`, `queries` and `opportunities` is " +
        "measured in — next to every Market DataForSEO serves. Free and offline: the " +
        "country table is in the code, so nothing is asked and nothing is billed. " +
        "`configured` false means the SITE SETTINGS NAME NO MARKET and the site is on " +
        "the default, which is THE UNITED STATES IN ENGLISH. A wrong Market is worse " +
        "than no data: the numbers arrive, they look right, and they are about another " +
        "country — where no data at least reads as no data. printfeest.nl is a Dutch " +
        "site that had never set one; its 31 planned keywords reported 10 searches a " +
        "month between them, and 29 of the 31 read \"too rare for the vendor to " +
        "report\". The same plan in the Netherlands reports demand in the thousands. " +
        "READ THIS FIRST whenever `registry_health` " +
        "says a plan has almost no demand and the keywords are not in English. " +
        "`served` names all 143 countries with the languages each one is served in, " +
        "its primary search language first — pass `search` to narrow it to a country " +
        "name or a two-letter code. `provider` says which DataForSEO product answers: " +
        "a `google-ads` country reports no difficulty and no search intent at all, so " +
        "those columns cannot arrive for it.",
      inputSchema: {
        site,
        search: z
          .string()
          .optional()
          .describe(
            "Keep only the served countries whose name contains this, or whose " +
              "two-letter code equals it. Absent returns all 143.",
          ),
      },
    },
    async ({ site, search }) => {
      try {
        return asReport(await market.read(toSiteId(site), search))
      } catch (cause) {
        return rejection(cause)
      }
    },
  )

  server.registerTool(
    "market_set",
    {
      // The write an agent reaches for after `market` shows the default on a
      // site that is not English. Two things belong in the description because
      // they are the two an agent gets wrong: that the language is optional
      // (it would otherwise guess one, and a guessed language is what
      // DataForSEO charges to reject), and that the stored numbers do not
      // travel with the Market.
      description:
        "Set the site's Market, and change NOTHING ELSE in its Site settings — this " +
        "is a targeted patch, so the site's analytics, revenue, brand terms and " +
        "sitemap URL are left exactly as stored. `languageCode` is optional and is " +
        "best left out: the country's primary search language is used, which is what " +
        "the site wants in nearly every case. A location and language pair DataForSEO " +
        "does not serve is REFUSED before anything is stored, because DataForSEO bills " +
        "for a task it rejects; the error names the languages that country is served " +
        "in. Take `locationCode` from `market`, never from memory. " +
        "THE STORED KEYWORD METRICS DO NOT MOVE WITH THE MARKET: they are keyed by " +
        "country and language, so a change leaves an empty cache, every planned " +
        "keyword reads `unmeasured` in `registry_health`, and each one must be asked " +
        "at DataForSEO again — which is billed per term. Run `keywords_refresh` next, " +
        "then read `registry_health` for the new numbers.",
      inputSchema: {
        site,
        locationCode: z
          .number()
          .int()
          .describe("DataForSEO location code, e.g. 2528 for the Netherlands."),
        languageCode: z
          .string()
          .optional()
          .describe(
            'Language code, e.g. "nl". Omit to take the country\'s primary search ' +
              "language, which is the first entry in that country's `languageCodes`.",
          ),
      },
    },
    // The pair is checked here, before the seam, and this is the only surface
    // that offers the write — so a Market that DataForSEO will not answer never
    // reaches the Catalog. The check itself is the Market table's, not this
    // adapter's; all this decides is that a refusal comes before a store.
    async ({ site, locationCode, languageCode }) => {
      const candidate = Market.setting(locationCode, languageCode)
      if (candidate.problem)
        return errorResult(
          new UnservedMarketError({
            locationCode: candidate.locationCode,
            languageCode: candidate.languageCode,
            reason: candidate.problem,
          }),
        )
      try {
        return asReport(
          await market.set(toSiteId(site), {
            locationCode: candidate.locationCode,
            languageCode: candidate.languageCode,
          }),
        )
      } catch (cause) {
        return rejection(cause)
      }
    },
  )

  // --- keyword discovery (spends money; see the tool descriptions) ---

  server.registerTool(
    "keywords_discover",
    {
      // The description carries the price, the filters, and the relevance trap,
      // because an agent reads only this before deciding how to call it and all
      // three are things it would otherwise get wrong: it would run a seed it
      // has already run, it would ask for the maximum limit because more looks
      // better, and — the expensive one — it would treat a high search volume
      // as evidence that a keyword is worth having.
      description:
        "Expand one seed keyword at DataForSEO and return what survives filtering. " +
        "STORES NOTHING: you are the relevance judge, and `keywords_propose` stores " +
        "the rows you keep (free, no second vendor call). COSTS MONEY: the Labs " +
        "expansions bill about $0.0001 per row returned plus $0.01 for the task, so " +
        "`limit` is the price of the call — leave it at the default of 200 unless a " +
        "narrower run came back almost empty. " +
        "READ EVERY ROW AND KEEP ONLY WHAT IS ABOUT THIS SITE'S SUBJECT. Every " +
        "filter here is numeric or structural, so none of them knows what the site " +
        "is about. A WebGPU animated-background library seeded \"hero background\" " +
        "and \"hero animation\" and got `big hero animation` (201,000/mo, the Disney " +
        "film), `my hero academia background` (anime), `clone hero background` (a " +
        "rhythm game), `folk hero background 5e` (Dungeons & Dragons) and `hero arts " +
        "background stamp` (craft supplies): 96.6% of the volume was about something " +
        "else, and the biggest numbers were the worst rows — a word with a second " +
        "meaning is a word two audiences search. Check the seed's words for other " +
        "meanings before you believe a volume. `source: \"related\"` is the noisiest " +
        "for exactly the reason it is useful: its answers need not contain the seed. " +
        "Filters out, and counts separately: rows answered twice, keywords already in " +
        "the registry or already proposed or dismissed, brand and site: queries, " +
        "anything under `minVolume`, and optionally anything over `maxDifficulty` or " +
        "outside `intents`. Those counts plus the returned keywords add up to " +
        "`returned`, which is what was charged. Read them before re-running: an empty " +
        "result with a high droppedKnown means the seed is exhausted, not that the " +
        "subject has no demand. Proposals are NOT registry rows — they wait for a " +
        "person, or for a `registry_add` call once one is agreed.",
      inputSchema: {
        site,
        seed: z.string().describe("The keyword to expand."),
        source: z
          .enum(["suggestions", "related"])
          .optional()
          .describe(
            "suggestions (default) returns long-tail phrases containing the seed. " +
              "related returns terms Google relates to it, which need not contain it " +
              "— the only one that finds a subject the site does not cover. Ignored " +
              "in markets DataForSEO serves through Google Ads, which has one " +
              "expansion and reports no difficulty or intent.",
          ),
        limit: z
          .number()
          .optional()
          .describe("Rows to ask for, 1-1000. Default 200. This is the price."),
        minVolume: z
          .number()
          .optional()
          .describe(
            "Monthly searches a keyword must report to be proposed. Default 10; a " +
              "keyword the vendor reports nothing for is not evidence of demand.",
          ),
        maxDifficulty: z
          .number()
          .optional()
          .describe(
            "Drop keywords harder than this (0-100). Absent by default: compare it " +
              "to the site's domain rating from `dashboard` rather than guessing, " +
              "and prefer leaving it off so the reader can judge the numbers.",
          ),
        intents: z
          .array(z.string())
          .optional()
          .describe(
            'Keep only these search intents, e.g. ["informational"]. Rows with no ' +
              "reported intent are kept either way.",
          ),
      },
    },
    async ({ site, ...rest }) => {
      const id = toSiteId(site)
      return run(id, scopedDiscovery(KeywordDiscovery.use.discover(rest), id))
    },
  )

  server.registerTool(
    "keywords_propose",
    {
      // The second half of a discovery run, and the only place a proposal is
      // written. The description has to say "unchanged", because the numbers on
      // a proposal are the vendor's as they read at the run and there is no
      // second call that could fetch them again.
      description:
        "Store keywords from a `keywords_discover` run as proposals for a person to " +
        "review. FREE: it writes this site's own store and asks the vendor nothing, " +
        "so the run is paid for once however many rows you keep. Pass back the rows " +
        "you judged to be about this site's subject, UNCHANGED from the discover " +
        "result — the numbers on a proposal are the vendor's, frozen as they read at " +
        "the run. Name only the relevant ones: a list with hundreds of off-subject " +
        "rows in it is worse than no list, because a person then has to dismiss every " +
        "one by hand. Skips, and counts separately: keywords already in the registry " +
        "or already proposed or dismissed, brand and site: queries, and rows named " +
        "twice. The volume floor is NOT re-applied — a term you know the subject for " +
        "is yours to keep. Proposals are NOT registry rows; `registry_add` is how one " +
        "is accepted.",
      inputSchema: {
        site,
        keywords: z
          .array(
            z.object({
              keyword: z.string(),
              seed: z.string().describe("The seed the run expanded."),
              source: z.enum(["suggestions", "related", "google-ads"]),
              searchVolume: z.number().nullable(),
              difficulty: z.number().nullable(),
              costPerClick: z.number().nullable(),
              competition: z.number().nullable(),
              intent: z.string().nullable(),
            }),
          )
          .describe(
            "The rows to keep, copied from `keywords_discover`'s `keywords` array. " +
              "The market, the status and the instant are the server's to set, so " +
              "they are ignored if you send them.",
          ),
      },
    },
    // No second decode over the zod one, unlike `registry_add`: there the zod
    // schema is loose (every field an optional string) and `RegistryAddInput`
    // is what validates. Here the zod object names exactly the fields
    // `ProposalInput` holds, so it both validates them and strips the market,
    // the status and the instant a caller pasted along — and a
    // `Schema.decodeUnknownSync` after it could not fail, which is a guard no
    // test can reach.
    async ({ site, keywords }) => {
      const id = toSiteId(site)
      return run(id, scopedDiscovery(KeywordDiscovery.use.propose(keywords), id))
    },
  )

  server.registerTool(
    "keywords_proposed",
    {
      description:
        "The stored keyword proposals still waiting on a decision, strongest demand " +
        "first, with the market they were found in and the demand they add up to. " +
        "The same document as `GET /api/keywords/proposed`. Free — reads nothing but " +
        "this site's own store. Excludes dismissed proposals and any keyword the " +
        "registry has since taken. Each row carries the vendor's numbers as they " +
        "read when it was proposed, which is why a row may disagree with " +
        "`registry_health`: that reports the current metric.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      // Through `Reports`, not `KeywordDiscovery`, so this tool and the HTTP
      // route answer with one shape. `KeywordDiscovery.proposed()` returns a
      // bare array; the report adds the Market and the totals, and a client
      // reading both surfaces should not have to know which one it is on.
      return run(id, scoped(Reports.use.proposedKeywords(), id))
    },
  )

  server.registerTool(
    "keywords_dismiss",
    {
      description:
        "Set proposals aside by keyword; returns how many changed. Free. A dismissed " +
        "keyword stays dismissed: a later `keywords_discover` run that finds it again " +
        "drops it as known rather than offering it, which is what makes repeated runs " +
        "on one seed useful. Only a stored proposal can be dismissed — a row you read " +
        "in a discover result and never proposed was never offered to anybody, and " +
        "naming it here changes nothing.",
      inputSchema: {
        site,
        keywords: z.array(z.string()).describe("The keywords to dismiss."),
      },
    },
    async ({ site, keywords }) => {
      const id = toSiteId(site)
      return run(
        id,
        scopedDiscovery(
          KeywordDiscovery.use.dismiss(keywords).pipe(
            Effect.map((dismissed) => ({ dismissed })),
          ),
          id,
        ),
      )
    },
  )

  server.registerTool(
    "keywords_refresh",
    {
      description:
        "Ask DataForSEO about the registry's planned keywords and store the answers, " +
        "so `registry_health`, `registry` and `queries` report demand for them. " +
        "COSTS MONEY, but it is bounded and cheap beside `keywords_discover`: it asks " +
        "only about keywords the plan already names, in batches, and it skips every " +
        "keyword whose stored answer is under 30 days old — so a second call in the " +
        "same month sends nothing and costs nothing. Brand and site: keywords are " +
        "never asked about. Run it after `market_set`, since a Market change leaves " +
        "every planned keyword unmeasured, and whenever `registry_health` reports " +
        "keywords as `unmeasured`. `candidates` counts the keywords offered; " +
        "`refreshed.asked` counts the ones that got past those filters and were paid " +
        "for, and `refreshed.unreported` the ones DataForSEO had no volume for — that " +
        "is an answer, not a failure, and it is stored so it is not paid for twice. " +
        "`refreshed` is null when the server has no DataForSEO key. The daily sync " +
        "asks about these same keywords plus the queries the site already draws " +
        "impressions on; this is the half you can ask for now.",
      inputSchema: { site },
    },
    async ({ site }) => {
      const id = toSiteId(site)
      return run(id, scopedMetrics(KeywordMetrics.refreshPlanned(), id))
    },
  )

  // --- writes (no warm-on-read; recording an action shouldn't fetch) ---

  server.registerTool(
    "registry_add",
    {
      description:
        "Append a validated registry row (keyword mapping or inventory page).",
      inputSchema: {
        site,
        target: z.string().describe('Target page path starting with "/".'),
        keyword: z
          .string()
          .optional()
          .describe("Keyword to map; omit for an inventory-only row."),
        cluster: z.string().optional(),
        intent: z.string().optional(),
        priority: z.string().optional(),
        why: z.string().optional().describe("Why this is an opportunity."),
        publishedAt: z.string().optional().describe("YYYY-MM-DD."),
        baselineDate: z.string().optional().describe("YYYY-MM-DD."),
        status: z.string().optional(),
      },
    },
    async ({ site, ...rest }) => {
      const input = Schema.decodeUnknownSync(RegistryAddInput)(rest)
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.registryAdd(input), id))
    },
  )

  server.registerTool(
    "registry_set",
    {
      description:
        "Patch existing registry rows for a target (optionally a single " +
        "keyword). Free. `status`, `whyOpportunity`, `priority`, `publishedAt` " +
        "and `baselineDate` are reported ONCE PER TARGET rather than per " +
        "keyword, so passing `keyword` alongside any of them is refused: the " +
        "change would either not show at all or relabel the whole target. " +
        "Patch those without a `keyword`. `cluster` and `intent` are carried " +
        "per keyword and can be patched either way.",
      inputSchema: {
        site,
        target: z.string().describe("Target page path to update."),
        keyword: z
          .string()
          .optional()
          .describe("Restrict the update to this keyword's row."),
        patch: z
          .object({
            cluster: z.string().optional(),
            intent: z.string().optional(),
            priority: z.string().optional(),
            publishedAt: z.string().optional(),
            baselineDate: z.string().optional(),
            status: z.string().optional(),
            whyOpportunity: z.string().optional(),
            newTargetUrl: z.string().optional(),
          })
          .describe("Fields to change; at least one is required."),
      },
    },
    async ({ site, target, keyword, patch }) => {
      const decoded = Schema.decodeUnknownSync(RegistryPatch)(patch)
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.registrySet(target, keyword, decoded), id))
    },
  )

  server.registerTool(
    "registry_remove",
    {
      description:
        "Delete registry rows for a target, or one keyword of it. Free. Naming " +
        "a target with no `keyword` retires the whole page from the plan, which " +
        "is allowed — a page can stop being a target without being deleted from " +
        "the site. Refuses rather than answers zero when nothing matches, so a " +
        "cleanup that names the wrong row says so instead of reporting work it " +
        "did not do. Removing a keyword does NOT dismiss it: it goes back to " +
        "being un-planned, and a later `keywords_discover` run may offer it " +
        "again as a proposal.",
      inputSchema: {
        site,
        target: z.string().describe('Target page path starting with "/".'),
        keyword: z
          .string()
          .optional()
          .describe("Remove only this keyword's row; omit to remove every row of the target."),
      },
    },
    async ({ site, target, keyword }) => {
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.registryRemove(target, keyword), id))
    },
  )

  server.registerTool(
    "log_add",
    {
      description: "Record an action or note against a page in the action log.",
      inputSchema: {
        site,
        path: z.string().describe('Page path starting with "/".'),
        kind: z
          .string()
          .describe(
            "One of: publish, content-update, title-change, internal-links, consolidation, note.",
          ),
        date: z.string().optional().describe("YYYY-MM-DD (defaults to today)."),
        note: z.string().optional(),
      },
    },
    async ({ site, ...rest }) => {
      const input = Schema.decodeUnknownSync(LogAddInput)(rest)
      const id = toSiteId(site)
      return run(id, scoped(Reports.use.logAdd(input), id))
    },
  )

  return server
}

// A Web Standard fetch handler for the MCP surface: a fresh stateless
// server+transport per request keeps JSON-RPC state isolated, and the Web
// Standard transport speaks the Request/Response model directly. PLO-276 mounts
// this at `/mcp` behind the shared bearer gate.
export const mcpHandler =
  (run: RunTool, market: MarketTool) =>
  async (request: Request): Promise<Response> => {
    const server = buildMcpServer(run, market)
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await server.connect(transport)
    return transport.handleRequest(request)
  }

export * as Mcp from "./mcp"
