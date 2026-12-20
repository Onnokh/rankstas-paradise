# Ranksta's Paradise

The vocabulary of a local-only tool that tracks Google Search Console performance for one or more sites, maps intended keywords to URLs, and classifies where there are opportunities to win or recover traffic. This glossary describes the *application's* domain language — not SEO content itself. Terms are anchored in standard SEO / Search Console usage; where the app bends a term, that is noted.

## Language

### Sites & pages

**Site**:
A tracked web property. Each site has isolated Search Console history, registry, and sitemap state.

**Catalog**:
The stored list of sites and their settings, in the app-level database. The server reads it on every request and the settings routes write it. A legacy `config.json` is imported into it once.
_Avoid_: "config" for the list of sites.

**Site settings**:
Everything a catalog entry holds except its id: the Search Console property, name, origin, sitemap URL, brand terms, the market, and the analytics and revenue provider blocks. Never a vendor key.

**Market**:
The country and language a site's keyword demand is measured in — one per site, stored as a DataForSEO location code and language code. Every Keyword metric belongs to exactly one market, because a search volume is only comparable with another volume from the same one. A site that names no market is measured in the United States in English. Language, not country, is the axis that matters: a German visitor to an English site searches in English.
_Avoid_: "location" or "locale" on their own; "country" (a market is a country *and* a language). The Registry used to carry a per-row `country` column; it was unvalidated free text, nothing read it, and it is gone — a row cannot be in a different market from the site it belongs to.

**Served market**:
One country DataForSEO answers keyword data for, with every language it serves for that country and the product that answers. The 143 of them are held in the code, not asked for: DataForSEO bills for a location and language pair it rejects, so a Market has to be checkable against this list before it is stored and again before a request is paid for. A market must be one of these; a market that is not is a settings mistake and never a vendor failure.
_Avoid_: "supported country"; treating the list as the site's own markets — a site has exactly one Market, and these are the ones it may choose from.

**Vendor key**:
The API key a provider (Polar, Rybbit, Ahrefs, DataForSEO) is read with. Stored encrypted in the vault, addressed by scope (a site, or the app) and purpose (the provider name), and handed to the provider's adapter under the environment variable it reads. The environment variable is the fallback. Never part of Site settings.
_Avoid_: "secret" for the concept in prose (the code's name for the vault entry); "credential".

**Client**:
One program that talks to the server with its own API key: a Mac, a TUI, an agent. A client's key is shown once when the client is created; the server keeps only a hash and the key's first characters, and revoking the client ends the key. The shared `RP_TOKEN` is the bootstrap and break-glass token beside them.
_Avoid_: "client token" (the keys are API keys now); "user" for a client — a client is a program, a user is a person.

**API key**:
The long-lived credential a Client carries. Minted and checked by Better Auth, prefixed `rp_`, hashed at rest, and revoked by disabling it rather than deleting it, so a revoked client stays on the list with the date. A machine never has a Session.

**Session**:
What a person gets by signing in with Google. Short-lived, carried in a cookie, and accepted by the bearer wall beside an API key. Who may sign in is fixed by an allowlist; a Session is never issued to a program.
_Avoid_: using "session" for a Client's API key, or for an analytics visit.

**Sign-in grant** / **data grant**:
The two separate Google authorizations. The sign-in grant asks only for `openid`, `email` and `profile`; the data grant asks for Search Console and AdSense scopes. They are kept apart because a grant holding a sensitive scope expires every 7 days while the consent screen is in Testing, which would make signing in itself break weekly.
_Avoid_: "the Google login" for both — say which grant.

**Page**:
A URL on a site — the Search Console "Page" dimension, and the unit measured by true totals.
_Avoid_: "target" as a synonym (a target URL is a narrower idea; see below).

**Target URL**:
The page a keyword is assigned to rank on. Shorthand: "target". Not a first-class entity — just a page a keyword points at. One page can be the target URL for many keywords.

**Inventory-only page**:
A sitemap URL tracked with a blank keyword: it collects page-level performance without being a keyword target, and is judged on all-queries. Its opposite is a keyword target.
_Avoid_: "PAGE row".

### Keywords & planning (the registry)

**Registry**:
The SEO plan: the CSV mapping of keywords to target URLs, with each row's intent, priority, rationale, and phase.
_Avoid_: "SEO plan" as a competing noun.

**Keyword**:
A *target keyword* — the search term you intend a page to rank for. Planned, lives in the registry.
_Avoid_: using "query" for a planned term.

**Cluster**:
A group of related keywords sharing a target URL and theme (a topic cluster).

**Intent**:
The search intent behind a keyword.

**Priority**:
The planned importance of a keyword target.

**Rationale**:
The recorded reason a cluster is worth targeting (the `why_opportunity` column).

### Queries & measurement

**Query**:
The actual search term a user typed, as reported by Google Search Console. Observed, not planned.
_Avoid_: using "keyword" for an observed term.

**Brand query**:
A query containing the site's brand name. Its complement is **non-brand**.

**Operator query**:
A query that is a Google search-operator expression rather than a search term — a query holding an operator token followed by a colon (`site:`, `inurl:`, `intitle:`, `intext:`, `allintitle:`, `allinurl:`, `allintext:`, `cache:`, `related:`, `filetype:`). Search Console reports these as Query rows, with impressions, because somebody ran such a search in Google. Kept in the ledger and counted in all-queries, non-brand, and true totals; ruled out of Opportunity detection and of every surface that offers Queries as keyword candidates.
_Avoid_: "operator" on its own; "junk query".

**All-queries**:
Metrics summed from stored per-query rows, brand *included*. Inventory-only pages are judged on this.

**Non-brand**:
The all-queries metrics with brand queries filtered out. Keyword targets are judged on this.

**True totals**:
Clicks and impressions from Google's query-*less* daily totals — the honest headline numbers, including the long-tail traffic Google withholds from per-query rows.

**Google AI**:
The part of the true totals that Google's AI surfaces (AI Overviews and AI Mode) earned, as Search Console reports it under its `generativeAi` scope. Clicks, impressions, and CTR by day and by page, from 2026-05-18 on. Counted inside the true totals, not added to them. Google gives it no Query breakdown and no position.
_Avoid_: "AI traffic" (it is search clicks, not visits); "SGE".

**Window**:
A rolling N-day period (default 28). Reports compare the current window against the previous one.

**Baseline**:
A target URL's pre-launch 28-day window — the reference point for measuring lift after launch.

### Keyword demand

**Keyword metric**:
What DataForSEO says about one term in one Market: its search volume, difficulty, cost per click, competition, intent, and monthly searches. Cached, not accumulated — every number can be asked for again, so a stored answer older than thirty days is stale rather than historical, and is replaced. Held for planned Keywords and for observed non-brand Queries alike. A brand query and an operator query are never asked about, because the vendor charges per term and neither answer could change a decision. A planned Keyword that is a brand query therefore carries its own verdict rather than reading as unmeasured: the first asks nothing of the reader, and the second asks them to measure it.

A metric is also held for a Keyword the vendor said *nothing* about. DataForSEO answers with one row per term it knows and silently omits the rest, so silence is its answer — "no data for this" — and it is stored as a row with every number null. Two reasons it must be: without a row the Keyword reads as never asked, which is false about a term just paid for and points at the opposite fix; and the thirty-day rule can only skip a Keyword that has a row, so an unrecorded silence is re-asked and re-billed on every Sync for ever.
_Avoid_: "keyword data"; "SEO metrics"; treating an absent number as a zero — a null means "not told", which leads to the opposite decision from "nobody searches this".

**Search volume**:
A term's average monthly searches over the newest twelve months, in its Market. The number that tells you whether demand exists behind a Keyword the Registry aims at, or behind a Query the site already draws impressions on.
_Avoid_: "volume" for anything else; "traffic" (that is clicks and visits).

**Difficulty**:
How hard the first page of results is to reach for a term, 0–100, in its Market. Read against the site's Domain Rating: a term is worth planning when demand is real and difficulty is within reach. Absent for the countries DataForSEO serves from Google Ads rather than Labs, which does not measure it.
_Avoid_: "KD"; "competition" as a synonym — that is the paid-auction measure below.

**Cost per click**:
What an advertiser pays for one click on the term, in its Market's currency. A proxy for commercial value, not for organic effort.

**Competition**:
How contested the term is among *advertisers*, 0–1. A paid-auction measure, and not a substitute for difficulty.

**Monthly searches**:
A term's volume month by month, as far back as the vendor holds it — about eight years, and its length is the vendor's to decide. The history behind the twelve-month average, and the only thing that answers two questions the average hides: when in the year demand peaks, and whether the term is growing or dying. A term with a December peak and a term with flat demand report the same search volume, and so do a term that has halved and one that has doubled.
_Avoid_: "the last twelve months" — that is the search volume, not this.

### Keyword discovery

**Seed**:
A Keyword handed to DataForSEO to be expanded, so it answers with terms nobody named. Always one term per run, so every keyword found has a seed to attribute it to.
_Avoid_: "query" (that is a term Google already showed the site for); "keyword" alone, which loses the direction of the expansion.

**Expansion**:
One paid request that turns a Seed into keywords the Site does not have. Three exist, and which one runs is decided by the Market, not the caller: *suggestions* returns long-tail phrases that contain the seed, *related* returns terms Google itself relates to it (which need not contain it, and is the only one that can find a subject the Site does not cover), and the Google Ads expansion serves the 49 Markets Labs does not — reporting no difficulty and no intent, like every Google Ads answer.
_Avoid_: "keyword research"; "suggestions" for the whole family. Unlike a Keyword metric, an expansion's cost is not knowable before the call: the vendor decides how many rows to return, so the row limit is the price.

**Discovered keyword**:
One row an Expansion answered with, kept because it passed every filter, and judged by nobody yet. Not a Proposal: the filters are all numeric or structural — a volume floor, a difficulty ceiling, an intent, the brand test, the already-known test — so not one of them knows what the Site is about. `big hero animation` reports 201,000 searches a month, clears every filter there is, and is about a Disney film. A run therefore stores nothing; it answers with these and waits to be told which of them are about the subject.
_Avoid_: "candidate"; reading a large search volume as evidence a row is worth having — on an ambiguous Seed the strongest rows are usually the ones about the other meaning, because a word two audiences search is a word with two meanings.

**Relevance**:
Whether a Discovered keyword is about the Site's subject at all. The one judgement in keyword discovery that no number can make and that the domain cannot make either: it needs to know what the Site is for, so it belongs to whoever asked for the run — the agent on the MCP surface, which sees the rows and knows the Site. Judging it is not free of the vendor's price and not a second request either: the rows are already paid for and already in the caller's hands, so the judgement costs nothing but reading.

**Proposal**:
A Discovered keyword somebody judged relevant, stored, and waiting on a person. Carries the vendor's numbers as they read at the moment it was proposed, frozen: a Keyword metric is re-asked and overwritten, and a proposal is the record of why this term looked worth the work. A proposal is not a Registry row and never becomes one on its own.
_Avoid_: "suggestion"; "candidate"; calling a proposal "planned" — the plan is the Registry; calling every row a run returns a proposal — a row nobody judged is a Discovered keyword, and the difference is the whole reason a reader's list is worth opening.

**Dismissed**:
A Proposal a person has set aside. Permanent in the one way that matters: a later run on the same Seed will find the same term and must not offer it again. Only a Proposal can be dismissed — a Discovered keyword nobody proposed was never offered to a person, so there is no decision to hold.
_Avoid_: "rejected"; "deleted" — the row stays, which is what makes the decision hold.

**Accepted**:
Not a status. A Proposal is accepted by adding a Registry row for it, and a keyword the Registry holds stops being proposed — so a term added by hand and a term accepted from the list read exactly the same, which is the honest reading of both.

### Analysis & status

**Opportunity**:
A detected chance to win or recover traffic on a page or query, classified into one of four kinds below.
_Avoid_: "signal".

**Striking-distance**:
An opportunity kind: a query ranking just outside the results that pay off (roughly positions 11–20), close enough to push onto page one.

**CTR**:
An opportunity kind: a page or query earning far fewer clicks than its impressions and position should yield.

**New-demand**:
An opportunity kind: a newly appearing query with no keyword target mapped to it yet.

**Cannibalization**:
An opportunity kind: multiple pages competing for the same query, splitting its performance.

**Verdict** (app-specific):
The application's per-page judgment of performance — one of `improving`, `declining`, `needs-optimization`, `needs-attention`, `new-visibility`, `no-visibility`, `steady`, or `awaiting-launch`.

**Phase** (app-specific):
The launch stage of a keyword target, in lifecycle order: **NEW** (the site has no query data at all yet), **PRE** (the synced data has not yet passed its published/baseline date, or no date is set), **NONE** (measured past the baseline, no impressions yet), **LIVE** (it has impressions). Two more cover non-targets: **PAGE** (an inventory-only row — tracked, but with no keyword to launch) and **UNMAPPED** (a page with no registry row at all). Distinct from Verdict — Phase is about launch timing, Verdict is about performance.

**Indexed**:
Whether Google's URL Inspection reports a target URL as in its index. Un-indexed targets are dimmed in the interface.

### Visits (analytics)

The second ledger. Search Console says how a site is *found*; the analytics provider says what happens once people *arrive*. Both series are keyed by page and day so a report can set them side by side.

**Analytics provider**:
The web-analytics product a site sends its visits to — Rybbit, Umami, GA4, or another. One per site, named in the site's config; Ranksta only reads from it. Every provider's data is stored in the same canonical form, so a site can change provider and keep its history.
_Avoid_: naming the product where the concept is meant ("the Rybbit numbers").

**Pageview**:
One load of a page, as the analytics provider counts it.

**Visit**:
One session on the site, as the analytics provider counts it. Counts sum across days.
_Avoid_: "session".

**Visitor**:
One distinct person on one day, as the analytics provider counts it. Does not sum across days, so it is only shown per day.

**Event**:
A named custom action the site reports to its analytics provider (`purchase`, `download_shader`), counted per day. Observed, like a Query. Not an Action — an Action is a change *we* made to a page; an Event is something a *visitor* did.

**Acquisition**:
Where a site's Visits came from, counted per day: one row per value of one of five dimensions — Referrer, Channel, and the three UTM tags. The fourth series of the visits ledger, beside site totals, pages and Events. A visit's origin is a property of the Visit, so the count is Visits and never Pageviews. A blank value is never a row: a blank referrer is a direct visit, and Direct is a Channel; a blank UTM tag is an untagged link, which is nearly every visit.
_Avoid_: "source" for the concept — `source` is the column that names which provider wrote a row, and `utm_source` is one of the dimensions; "traffic sources".

**Referrer**:
The host a Visit came from, with its `www.` stripped (`google.com`, `reddit.com`), as the analytics provider reports it. A host, never a full URL: that is the grain every provider lists referrers at, and the grain a reader compares.

**Channel**:
The analytics provider's own grouping of a Visit's origin — Direct, Organic Search, Organic Social, Referral, Paid Search, Email, and whatever else the provider names. The words are the provider's; Ranksta does not re-derive them, because every provider's rules differ and none is wrong.

**UTM tag**:
One of the tags a link carried, as whoever made the link wrote it: `utm_source`, `utm_medium`, `utm_campaign`. Held as three dimensions of Acquisition; `utm_term` and `utm_content` are not held, because nobody tags these sites at that grain and each dimension is one more vendor call per synced day.

**Live visitors**:
The distinct people active on the site in the last thirty minutes, as the analytics provider counts them, with one count per minute of that window. Asked on demand and shown at most thirty seconds old; never stored, never on the dashboard.

**Online**:
The distinct people active on the site in the last five minutes: the ones there right now. The figure beside a site's name. The five minutes are what Rybbit and Umami call online; Live visitors is the wider window the realtime bars cover.

**Live event**:
One thing a visitor just did, as the provider recorded it: a Pageview, or an Event with its data, with the page it happened on and the visitor's country, browser and device. The rows of the Live feed. Asked on demand for the last thirty minutes, shown at most a few seconds old; never stored. Not an Event count: that is the per-day ledger.

**Live feed**:
The Live events of every site on the Overview, one row per visitor, newest first: a row is one person's run through one site — their Live events within ten minutes of each other — headed by the newest one, with the steps before it in a caption and the whole run under the pointer. Filtered by site and by kind before the runs are made. A visitor shows as a flag, a browser and a device, never as a made-up name. A row _arrives_ when its person's newest event is one the app has not shown yet — a new visitor, or a known one with a new step, which is the same row moved to the top; it comes in where it landed, and the rows under it step down at once.
_Avoid_: "session" for a run (a Visit is the provider's count; a run is the feed's own grouping, cut by the window); one row per event (that was the log the feed replaced).

**Visitor history**:
What the provider knows about one person of the Live feed over their whole recorded history, not the window: how many Visits it has counted for them, and when it first and last saw them. What says a returning visitor from a first-time one — a Live event on its own cannot, because the window is half an hour. Asked once a minute beside the feed, never stored.
_Avoid_: "sessions" for the count (it is Visits); reading it as a person — it follows the provider's device fingerprint, so one office network can read as one returning visitor and one person on a second browser as a new one.

**Returning visitor**:
A visitor whose Visitor history counts more than one Visit. A screen's word for a number the provider reports; the API says how many Visits and never who is loyal.

**Today**:
The provider's current calendar day in the site's time zone, so far: totals, one row per hour, pages and events. Stored in the ledger like every other day and re-fetched from the provider every five minutes until the day ends; the daily sync fetches the finished day once more. Search Console lags days, so Today has no Search Console figures.

**Traffic**:
Loosely, both. When a number is meant, say which: clicks (Search Console) or visits (analytics).

### Revenue (commerce)

The third ledger. Search Console says how a site is *found*, the analytics provider what people *do* there, the commerce provider what they *buy*. Keyed by day like the other two.

**Commerce provider**:
The product a site sells through — Polar, Stripe, Lemon Squeezy, or another. One per site, named in the site's config; Ranksta only reads from it, in the same canonical form whichever vendor it is. Its key is per account, so each site names the environment variable that holds it.
_Avoid_: naming the product where the concept is meant ("the Polar numbers").

**Order**:
One completed purchase, as the commerce provider counts it, on the day it was paid in the site's zone. Counts sum across days.
_Avoid_: "sale", "transaction".

**Revenue**:
What customers paid, summed over a day or a window, in the currency's minor unit (cents) on the wire and shown in the currency. Refunds do not reduce it.
_Avoid_: "gross".

**Net revenue**:
What reached the seller: revenue less refunds and less the commerce provider's fees, as that provider defines them. Compare it within one provider only; Revenue is the headline. Shorthand: "net".

### Work record

**Log**:
The chronological record of Actions and Notes for a site (the `action_log` table). Each entry is attached to a **Target URL / Page** by its path — never to an individual keyword row, so many keyword rows sharing one target share one log. Surfaced site-wide, on a page's detail, and as a recent-activity glance on Home.

**Action**:
A concrete change made to a page to influence its ranking, recorded so before/after windows can be compared — one of `publish`, `content-update`, `title-change`, `internal-links`, or `consolidation`.
_Avoid_: "intervention".

**Note**:
A free-form annotation recorded in the same log as actions, but *not* a change to the page. Separate from an Action.

### Data operations

**Sync**:
The daily refresh — fetch missing finalized days and reconcile the newest few.

**Backfill**:
A one-time historical fetch, asked for rather than scheduled. Search Console
reaches back as far as Google retains, roughly 16 months; visits reach back as
far as the analytics provider keeps them. Unlike a Sync, a backfill re-fetches
the days it covers whether or not the ledger already holds them — a day stored
as zeros is indistinguishable from a day that was truly quiet, and only the
caller knows which one it is repairing.

**Reconcile**:
Re-fetch the newest finalized days as a complete unit, to absorb Google's late processing.

**Finalized**:
A date whose Google data is settled enough to store.
