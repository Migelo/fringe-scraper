# AGENTS.md

Guidance for coding agents working in this repository.

## What this is

A scraper for Edinburgh Festival Fringe listings plus a static site that sorts
them by show time. No framework, no build step, no test suite.

```
src/fringe.js         Core: session, GraphQL paging, timezone, sorting, filters
src/cli.js            CLI — prints a day as table/JSON/CSV
src/export-site.js    Writes docs/data/*.json for the site
docs/index.html       The entire site: one file, vanilla JS, list + map views
docs/data/*.json      Scraped output, committed to the repo (~17 MB, 40 dates)
docs/data/venues.json Venue positions for the map (~50 KB, all dates share it)
```

`docs/` is published via GitHub Pages at https://migelo.github.io/fringe-scraper/.

## Commands

```bash
npm install                                   # PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 is fine; uses system Chrome
node src/cli.js --help
node src/cli.js -g COMEDY -d today --limit 20 # quick smoke test
node src/export-site.js --all                 # regenerate every date, ~45s
node src/export-site.js --venues-only         # just map positions, one request
```

There are no tests and no linter. Verify changes by running the CLI and by
serving `docs/` (`python3 -m http.server` from inside `docs/`) and loading it.
Hard-refresh when checking site changes — the HTML caches aggressively.

## Things that will bite you

These are all load-bearing. Each one was a real bug.

**Headless Chrome does not work.** The API's bot protection refuses it; requests
fail with `TypeError: Failed to fetch` and no response at all. `openSession`
therefore launches a *visible* window by default. Do not "fix" this with stealth
plugins, spoofed user agents, or CAPTCHA solvers — the tool is deliberately just
a real browser. The `--headless` flag exists only for experimentation and is
expected to fail. The consequence is that **nothing here can run in CI**; the
data is committed to the repo instead.

**Never hardcode the API credential.** The GraphQL endpoint needs a bearer token.
The site mints one for anonymous visitors by POSTing a fixed credential that it
publishes in its own JS bundle. `bootstrapToken` in `src/fringe.js` reads that
handshake out of the live bundle at runtime. Keep it that way — do not paste the
credential into source, and do not commit tokens.

**Times from the API are UTC, not local.** A show the site displays at 18:55
arrives as `17:55:00.000Z` during BST. Everything must go through `londonParts()`
(`Europe/London`). Never parse the timestamp with local-time assumptions or slice
the string.

**The Fringe day runs 06:00 to 06:00.** A 00:30 show is the tail of the previous
evening, not the start of the morning. This has to be applied in *two* places
that must agree, and getting only one right is a real bug that shipped: `expand()`
files each performance under `addDays(date, -1)` when it falls before the cutoff,
*and* rotation pushes it past the 23:xx rows when sorting. The site mirrors the
rotation in `rotateClock()`, and time-window filters compare on it too. Rotation
is not optional or a user preference — without it the order is simply wrong.

**Paging requires an explicit `sortBy`.** Without it the server reorders between
requests, page windows drift, and you silently get duplicates *and* missing
events (an early run lost ~14% of a day this way). `fetchEvents` pins
`sortBy: 'TITLE', sortBySeed: '0'`, dedupes by performance id and by slot, and
throws if the unique count falls short of `total`. The warning bypasses `log` on
purpose so `--quiet` cannot hide it. Do not downgrade it back to advisory.

**The API has no sold-out signal.** `soldOut` and `ticketsAvailable` are in the
schema but are `false` on every performance — a diagnostic over 24,471 rows found
no exceptions. `ticketStatus` is the only availability information that exists.
Don't reintroduce a filter based on the dead fields.

**Venue positions come from a second query, not the event rows.** `geoLocation`
on `VenueMaster` is a `"lat,lon"` *string*; there is no latitude/longitude pair,
and `address2` is often a fragment of `address1` rather than a continuation of
it. One `Venues` query returns all ~313 at `per: 500`, so `fetchVenues` is a
single request — don't put coordinates on the performance rows instead, which
would repeat them 61,806 times across the committed dataset for no gain. Rows
join to venues by title in the browser; ~0.1% name a space the venue list
doesn't carry, and the map reports those as unplaced rather than hiding them.

**The prune list must name `venues.json`.** It isn't a date file, so a `--all`
run deletes it unless it is in the `keep` set — the same trap that once deleted
38 date files.

**Schema introspection is blocked; invalid fields aren't.** `__schema` and
`__type` queries fail at the network level with `TypeError: Failed to fetch`,
but asking for a field that doesn't exist returns a normal GraphQL error naming
the type (`The field 'lat' does not exist on the type 'VenueMaster'`). The
reliable way to learn the schema is to read the operations and fragments out of
the site's own `_next` chunks, which is where `VenueMaster` and `geoLocation`
came from.

**Only `--all` may prune `docs/data/`.** A partial run refreshes a slice and must
merge into the published index; pruning on those deleted the other 38 date files
and required a full re-scrape to recover.

**One pass gets the whole festival — don't fan out.** Every event returns its
complete run of performances regardless of any date filter, so `--all` omits the
date filter and buckets locally: ~85 requests, ~45 seconds, all genres, all
dates. Querying per-date or per-genre multiplies that by ~15 for identical data.
Do not parallelise scraping across processes or agents; it is concurrent load on
one origin for no gain.

**Two CSS traps in the map view, both of which shipped as real bugs.** Leaflet's
stylesheet is injected at runtime, so it lands *after* the inline `<style>` and
wins every tie — the overrides need the `#map` prefix to outrank it, not merely
to scope, or the popup renders white in dark mode. And several panels toggle
with the `hidden` attribute, which any `display` rule silently outranks; a
`display: grid` on the map's loading overlay left an invisible click-blocker
across the whole map. `[hidden] { display: none !important; }` now guards that.

## Being a good citizen

The site rate-limits, and repeated automated loads *will* start timing out —
this happened during development. Pace requests (300 ms between pages is the
current default), reuse one browser session across dates, and never put a scrape
in a retry loop. If a command fails, read the error rather than re-running it.

## Style

- ES modules, Node ≥ 18, 2-space indent, single quotes, semicolons, ~100 cols.
- No dependencies beyond Playwright. `docs/index.html` stays a single file with
  no bundler, no build step and no framework. Its one runtime dependency is
  Leaflet for the map, pinned to a version and an SRI hash and injected only
  when a visitor opens the map — someone who stays in the list view never
  touches unpkg or the tile server. Keep it that way, and keep the
  OpenStreetMap attribution: the tiles are theirs.
- Comments explain *why*, especially for the non-obvious rules above. Skip
  comments that restate the code.
- Data written to `docs/data/` is deliberately slimmed (see `slim()`); it ships
  to every visitor, so don't add fields casually.

## Scope

Only fetch public listing data. Do not add anything that touches accounts,
baskets, checkout, or login — the API exposes those operations and they are off
limits. Ticket links point back to edfringe.com; keep it that way. This is an
unofficial tool and the data belongs to the Edinburgh Festival Fringe Society.
