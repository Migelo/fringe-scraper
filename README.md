# Fringe by Time

Scrapes Edinburgh Festival Fringe listings from [edfringe.com](https://www.edfringe.com/tickets/whats-on)
and sorts them by **show time** for a date you choose — the view the official site
doesn't give you.

**→ [migelo.github.io/fringe-scraper](https://migelo.github.io/fringe-scraper/)**

- **CLI** — print a day's listings as a table, JSON, or CSV.
- **Web page** — a static site with sortable columns, filters, and a map view.

## Quick start

```bash
npm install
node src/cli.js --genres COMEDY --date today
```

```
1136 performances on 2026-08-09 (Edinburgh time)

TIME   SHOW                                    VENUE                        LEN
-----  --------------------------------------  ---------------------------  ---
09:30  A Political Breakfast                   PBH's Free Fringe @ Greek …  60m
09:45  Holmes/Shah                             theSpaceTriplex              35m
10:00  Mat Smith: The Middle                   Laughing Horse @ City Cafe   60m
```

## CLI usage

```
  -d, --date <date>      Date to list: YYYY-MM-DD, today, tomorrow  (default: today)
  -g, --genres <list>    Comma-separated genres (default: all)
  -k, --keyword <text>   Free-text search
  -v, --venue <text>     Only venues/spaces matching this text
      --after <HH:MM>    Only performances starting at or after this local time
      --before <HH:MM>   Only performances starting at or before this local time
      --bookable         Only performances you can book online
      --free             Only free-ticketed shows
  -f, --format <fmt>     table | json | csv  (default: table)
  -o, --out <file>       Write output to a file instead of stdout
  -l, --limit <n>        Show at most n performances
      --headless         Run without a visible window (usually blocked by the site)
      --allow-partial    Accept an incomplete scrape instead of failing
      --quiet            Suppress progress messages
      --list-genres      Print valid genre values and exit
```

Examples:

```bash
# Everything on tonight from 6pm that still has tickets, as CSV
node src/cli.js -g COMEDY --after 18:00 --bookable -f csv -o tonight.csv

# Comedy and theatre at the Pleasance on a specific date
node src/cli.js -g COMEDY,THEATRE -d 2026-08-12 -v Pleasance
```

Genres: `CABARET`, `CHILDRENS_SHOWS`, `COMEDY`, `CIRCUS`, `EVENTS`, `EXHIBITIONS`,
`MUSIC`, `OPERA`, `SPOKEN_WORD`, `THEATRE`.

## The web page

Published at **<https://migelo.github.io/fringe-scraper/>**.

`docs/` is a static site served by GitHub Pages, with no build step. It reads the
JSON in `docs/data/`, and sorts and filters entirely in the browser: click any
column to sort, and filter by genre, time window, venue, or free text.

**Map view** plots the same filtered shows on Edinburgh, one pin per venue sized
by how many shows are on there; click a pin for that venue's programme in time
order. Filter to comedy after 20:00 and you can see which corner of town to head
for. The whole view — date, filters and all — lives in the URL, so `?view=map`
is shareable.

The map loads [Leaflet](https://leafletjs.com) and OpenStreetMap tiles on
demand: open the list view and nothing off-site is fetched at all.

Regenerate the data and push:

```bash
node src/export-site.js --all
git commit -am "Refresh listings" && git push
```

Every run also refreshes `docs/data/venues.json`, the venue positions the map
reads. `--venues-only` refreshes just those, in a single request, without
re-scraping the listings.

`--all` scrapes the entire festival in a single pass — every genre, every date,
about 45 seconds. It works because each event comes back with its complete run of
performances, so there is no need to query day by day: one pass of ~85 requests
replaces the ~1,250 a per-date-per-genre fan-out would need.

`--days N` scrapes today plus the next N-1 days and `--date YYYY-MM-DD` does one
specific day, if you only want a slice. Date files no longer covered by a run are
pruned automatically.

## How it works

The listings are not in the page HTML. edfringe.com is a Next.js app whose
"What's On" page fetches from a GraphQL endpoint
(`edfringe-tikketr-web-api.equhost.com/graphql`, operation `EventsSearch`).

Two things make that endpoint awkward to call directly:

1. **It requires a bearer token.** The site grants anonymous visitors one by
   POSTing a fixed "anonymous" credential — published in its own client bundle —
   to `/token`. This scraper reads that handshake out of the live bundle at
   runtime rather than keeping a copy in this repository.
2. **Its bot protection refuses headless browsers.** Requests from headless
   Chrome fail outright, so the scraper drives a normal visible Chrome window via
   Playwright and issues the query from inside a real page on edfringe.com. There
   is no attempt to defeat the protection — it simply behaves like a browser.

That last point means **this cannot run on GitHub Actions or any headless CI**,
which is why the published data is committed to the repo and refreshed by running
the exporter locally.

### Details worth knowing

- **Times are UTC in the API.** A show the site lists at 18:55 comes back as
  `17:55Z` during BST. Everything is converted to `Europe/London`, the timezone
  the festival publishes in.
- **The day runs 06:00 to 06:00.** The Fringe runs past midnight, so a 00:30
  show is the tail of that evening, not the start of the morning. Performances
  are filed under the Fringe day they belong to and anything before 06:00 sorts
  after the 23:xx shows, which is also why time filters compare on that rotated
  clock — `--after 20:00 --before 02:00` spans midnight.
- **There is no sold-out data.** The API returns `soldOut` and
  `ticketsAvailable` but never populates them. `ticketStatus` is the only real
  signal, which is what `--bookable` uses.
- **Paging needs an explicit sort.** Without `sortBy`, the server reorders
  between requests, so page boundaries drift and you get duplicates and gaps. The
  scraper pins the sort, deduplicates by event and performance id, and *fails*
  if the final count falls short of the reported total rather than publishing a
  short day. `--allow-partial` overrides that.
- **One row per performance, not per show.** A show with two slots on the same
  day appears twice, which is what you want when sorting by time.
- **Venue positions are a separate query.** The API publishes each venue's
  location as a `"lat,lon"` string, fetched once for all 313 venues rather than
  repeated on every performance row. One venue publishes no usable position, and
  a handful of listings name a space that isn't in the venue list; the map counts
  those rather than quietly dropping them.

## Being a good citizen

Requests are paced (300 ms between pages, ~22 pages for a day of comedy) and one
browser session is reused across dates. Please don't point this at the site in a
loop. The data belongs to the Edinburgh Festival Fringe Society; this is an
unofficial tool, not affiliated with them, and ticket links go back to
edfringe.com.
