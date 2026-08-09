# AGENTS.md

Guidance for coding agents working in this repository.

## What this is

A scraper for Edinburgh Festival Fringe listings plus a static site that sorts
them by show time. No framework, no build step, no test suite.

```
src/fringe.js       Core: session, GraphQL paging, timezone, sorting, filters
src/cli.js          CLI — prints a day as table/JSON/CSV
src/export-site.js  Writes docs/data/*.json for the site
docs/index.html     The entire site: one self-contained file, vanilla JS
docs/data/*.json    Scraped output, committed to the repo (~17 MB, 40 dates)
```

`docs/` is published via GitHub Pages at https://migelo.github.io/fringe-scraper/.

## Commands

```bash
npm install                                   # PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 is fine; uses system Chrome
node src/cli.js --help
node src/cli.js -g COMEDY -d today --limit 20 # quick smoke test
node src/export-site.js --all                 # regenerate every date, ~45s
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

**The Fringe day starts at 06:00.** Shows after midnight belong to the previous
evening. Sorting on the raw clock puts 00:30 shows at the top of the day, which
is wrong. `performancesOn` rotates anything before 06:00 to the end; the site
mirrors this in `minutesOf()` behind the "late shows last" toggle. Keep the two
implementations in agreement.

**Paging requires an explicit `sortBy`.** Without it the server reorders between
requests, page windows drift, and you silently get duplicates *and* missing
events (an early run lost ~14% of a day this way). `fetchEvents` pins
`sortBy: 'TITLE', sortBySeed: '0'`, dedupes by event id, dedupes performances by
performance id, and logs a warning if the unique count falls short of `total`.
Treat that warning as a failure, not noise.

**One pass gets the whole festival — don't fan out.** Every event returns its
complete run of performances regardless of any date filter, so `--all` omits the
date filter and buckets locally: ~85 requests, ~45 seconds, all genres, all
dates. Querying per-date or per-genre multiplies that by ~15 for identical data.
Do not parallelise scraping across processes or agents; it is concurrent load on
one origin for no gain.

## Being a good citizen

The site rate-limits, and repeated automated loads *will* start timing out —
this happened during development. Pace requests (300 ms between pages is the
current default), reuse one browser session across dates, and never put a scrape
in a retry loop. If a command fails, read the error rather than re-running it.

## Style

- ES modules, Node ≥ 18, 2-space indent, single quotes, semicolons, ~100 cols.
- No dependencies beyond Playwright. `docs/index.html` must stay dependency-free
  and self-contained — no bundler, no CDN scripts, no framework.
- Comments explain *why*, especially for the non-obvious rules above. Skip
  comments that restate the code.
- Data written to `docs/data/` is deliberately slimmed (see `slim()`); it ships
  to every visitor, so don't add fields casually.

## Scope

Only fetch public listing data. Do not add anything that touches accounts,
baskets, checkout, or login — the API exposes those operations and they are off
limits. Ticket links point back to edfringe.com; keep it that way. This is an
unofficial tool and the data belongs to the Edinburgh Festival Fringe Society.
