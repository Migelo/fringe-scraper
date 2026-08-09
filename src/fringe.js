/**
 * Core scraping logic for edfringe.com.
 *
 * The public site is a Next.js app that renders nothing useful server-side: the
 * listings come from a GraphQL API at edfringe-tikketr-web-api.equhost.com.
 * That endpoint sits behind Cloudflare and requires a bearer token that the site
 * issues to ordinary visitors as a cookie, so we drive a real Chrome via
 * Playwright, let the site hand us a normal anonymous session, and then run the
 * same query the site's own "What's On" page runs.
 */

const SITE = 'https://www.edfringe.com/tickets/whats-on?search=true';
const API = 'https://edfringe-tikketr-web-api.equhost.com/graphql';
const TOKEN = 'https://edfringe-tikketr-web-api.equhost.com/token';

/** The festival publishes and displays everything in Edinburgh local time. */
export const LONDON_TZ = 'Europe/London';

export const GENRES = {
  CABARET: 'Cabaret and Variety',
  CHILDRENS_SHOWS: "Children's Shows",
  COMEDY: 'Comedy',
  CIRCUS: 'Dance, Physical Theatre & Circus',
  EVENTS: 'Events',
  EXHIBITIONS: 'Exhibitions',
  MUSIC: 'Music',
  OPERA: 'Musicals and Opera',
  SPOKEN_WORD: 'Spoken Word',
  THEATRE: 'Theatre',
};

const EVENTS_SEARCH = `query EventsSearch($criteria: SearchCriteriaInput!) {
  events(input: $criteria) {
    total
    page
    per
    results {
      id
      title
      genre
      slug
      duration
      ageRestriction
      presentedBy
      priceType
      freeTicketed
      datesDisplay
      venues { title slug }
      spaces { title venueName }
      performances {
        id
        dateTime
        duration
        cancelled
        ticketStatus
      }
    }
  }
}`;

const VENUES_SEARCH = `query Venues($criteria: SearchCriteriaInput!) {
  venues(input: $criteria) {
    total
    results {
      id
      title
      slug
      geoLocation
      address1
      address2
      postCode
    }
  }
}`;

const partsFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * Split a UTC instant into its Edinburgh-local calendar date and clock time.
 * The API returns true UTC (a show the site lists at 18:55 comes back as
 * 17:55Z during BST), so every date/time decision has to go through here.
 */
export function londonParts(iso) {
  const p = Object.fromEntries(
    partsFmt
      .formatToParts(new Date(iso))
      .filter((x) => x.type !== 'literal')
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/**
 * Today's date in Edinburgh, as YYYY-MM-DD.
 *
 * The offset is applied as calendar arithmetic, not by adding 86,400,000 ms:
 * across a DST boundary a "day" is 23 or 25 hours, so epoch maths skips or
 * repeats a date.
 */
export function londonToday(offsetDays = 0) {
  const today = londonParts(new Date().toISOString()).date;
  return offsetDays ? addDays(today, offsetDays) : today;
}

/** Accepts today | tomorrow | yesterday | YYYY-MM-DD. */
export function resolveDate(spec) {
  const s = String(spec ?? 'today').trim().toLowerCase();
  if (s === 'today') return londonToday(0);
  if (s === 'tomorrow') return londonToday(1);
  if (s === 'yesterday') return londonToday(-1);
  // Round-tripping through addDays rejects 2026-13-45 and 2026-02-30, which a
  // shape-only regex would wave through to the API.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || addDays(s, 0) !== s) {
    throw new Error(
      `Invalid --date "${spec}". Use YYYY-MM-DD, today, tomorrow, or yesterday.`,
    );
  }
  return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Open a real browser session and return a `query(variables)` function that
 * runs GraphQL from inside the page, plus a `close()`.
 */
export async function openSession({ headless = false, log = () => {} } = {}) {
  const { chromium } = await import('playwright');

  // Headless Chrome is refused by the API's bot protection, so a real visible
  // window is the default here; --headless is kept only for experimentation.
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless });
  } catch {
    // Fall back to Playwright's bundled Chromium if system Chrome isn't wired up.
    browser = await chromium.launch({ headless });
  }

  const context = await browser.newContext({ locale: 'en-GB', timezoneId: LONDON_TZ });
  const page = await context.newPage();

  log('Opening edfringe.com to obtain a visitor session...');
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 });

  let token;
  try {
    token = await page.evaluate(bootstrapToken, { tokenUrl: TOKEN });
  } catch (err) {
    await browser.close();
    throw new Error(
      `Could not obtain a visitor token from edfringe.com (${err.message}). ` +
        'A visible browser is the default; the site is likely showing a check or a consent banner.',
    );
  }
  log('Session established.');

  const query = (variables, document = EVENTS_SEARCH) =>
    page.evaluate(
      async ({ url, q, vars, bearer }) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({ query: q, variables: vars }),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`API returned HTTP ${res.status}: ${text.slice(0, 200)}`);
        const json = JSON.parse(text);
        if (json.errors?.length) throw new Error(`GraphQL error: ${json.errors[0].message}`);
        return json.data;
      },
      { url: API, q: document, vars: variables, bearer: token },
    );

  return { query, close: () => browser.close() };
}

/**
 * Runs inside the page. Returns the bearer token the GraphQL API expects.
 *
 * The site grants read access to anonymous visitors by POSTing a fixed
 * "anonymous" credential — published in its own client bundle — to /token, then
 * caching the result in a short-lived cookie. We reuse an existing cookie when
 * one is present, and otherwise read the handshake out of the live bundle so
 * there is no copy of it checked into this repository.
 */
async function bootstrapToken({ tokenUrl }) {
  const cached = (document.cookie.match(/(^| )(access_token|auth_token)=([^;]+)/) || [])[3];
  if (cached) return decodeURIComponent(cached);

  const scripts = [...document.querySelectorAll('script[src]')]
    .map((s) => s.src)
    .filter((s) => s.includes('/_next/static/chunks/'))
    // The handshake lives in the shared _app chunk; check it first.
    .sort((a, b) => Number(b.includes('pages/_app')) - Number(a.includes('pages/_app')));

  let creds = null;
  for (const src of scripts) {
    const text = await fetch(src).then((r) => (r.ok ? r.text() : ''));
    const m = text.match(/username:\s*"([^"]+)"\s*,\s*password:\s*"([^"]+)"/);
    if (m) {
      creds = { username: m[1], password: m[2] };
      break;
    }
  }
  if (!creds) throw new Error('anonymous handshake not found in site bundle');

  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(creds),
  });
  if (!res.ok) throw new Error(`token endpoint returned HTTP ${res.status}`);

  const json = await res.json();
  if (!json?.token) throw new Error('token endpoint returned no token');

  document.cookie = `auth_token=${encodeURIComponent(json.token)}; path=/; max-age=1800`;
  return json.token;
}

/**
 * Page through every event running on `date` in the requested genres.
 * Returns the raw event objects (each still carrying its full run of dates).
 */
export async function fetchEvents({
  date,
  genres = [],
  keyword,
  per = 50,
  delayMs = 300,
  allowPartial = false,
  session,
  log = () => {},
}) {
  // Pin the sort explicitly: without it the server is free to reorder between
  // requests, which makes page boundaries drift and yields duplicates and gaps.
  const criteria = { page: 0, per, sortBy: 'TITLE', sortBySeed: '0' };
  // Omitting the date filter returns the whole festival. Each event carries its
  // full run of performances either way, so one unfiltered pass covers every day.
  if (date) criteria.onDates = [date];
  if (genres.length) criteria.genres = genres;
  if (keyword) criteria.keyword = keyword;

  const byId = new Map();
  let total = Infinity;
  let seen = 0;

  for (let page = 0; seen < total; page += 1) {
    const block = (await session.query({ criteria: { ...criteria, page } })).events;
    total = block.total;

    if (!block.results.length) break;
    for (const ev of block.results) byId.set(ev.id, ev);
    seen += block.results.length;

    log(`  fetched ${Math.min(seen, total)}/${total} events`);
    if (seen < total) await sleep(delayMs);
  }

  if (byId.size < total) {
    const missing = total - byId.size;
    const detail =
      `${missing} of ${total} event(s) missing — the listing shifted while paging. ` +
      'The result would be silently incomplete.';
    // Deliberately not routed through `log`: --quiet must not be able to hide a
    // data-integrity problem, and a short scrape must not be published as if it
    // were whole.
    process.stderr.write(`  warning: ${detail}\n`);
    if (!allowPartial) throw new Error(`${detail} Re-run, or pass --allow-partial to accept it.`);
  }

  return [...byId.values()];
}

/**
 * Two address lines into one.
 *
 * The second line is frequently a fragment of the first rather than a
 * continuation of it — "Roman Eagle Lodge, 2 Johnston Terrace" followed by
 * "2 Johnston Terrace" — so concatenating blindly stutters.
 */
function joinAddress(line1, line2) {
  const a = clean(line1);
  const b = clean(line2);
  const covers = (x, y) => y && x.toLowerCase().includes(y.toLowerCase());
  if (covers(a, b)) return a;
  if (covers(b, a)) return b;
  return [a, b].filter(Boolean).join(', ');
}

/** Edinburgh, generously bounded. Guards against a mis-parsed point in the sea. */
const CITY_BOUNDS = { minLat: 55.8, maxLat: 56.05, minLon: -3.5, maxLon: -2.9 };

/**
 * Every venue the festival lists, with the position it publishes.
 *
 * The API returns `geoLocation` as a "lat,lon" string rather than a pair of
 * numbers, and a handful of venues carry no usable point at all, so anything
 * that doesn't parse to somewhere in Edinburgh is dropped rather than plotted
 * off the coast of Africa.
 */
export async function fetchVenues({ per = 500, delayMs = 300, session, log = () => {} }) {
  const byId = new Map();
  let total = Infinity;

  for (let page = 0; byId.size < total; page += 1) {
    const block = (await session.query({ criteria: { page, per, sortBy: 'TITLE', sortBySeed: '0' } }, VENUES_SEARCH)).venues;
    total = block.total;
    if (!block.results.length) break;
    for (const v of block.results) byId.set(v.id, v);
    log(`  fetched ${byId.size}/${total} venues`);
    if (byId.size < total) await sleep(delayMs);
  }

  const venues = [];
  let unplaced = 0;

  for (const v of byId.values()) {
    const [lat, lon] = String(v.geoLocation ?? '').split(',').map(Number);
    const placed =
      Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= CITY_BOUNDS.minLat && lat <= CITY_BOUNDS.maxLat &&
      lon >= CITY_BOUNDS.minLon && lon <= CITY_BOUNDS.maxLon;

    if (!placed) {
      unplaced += 1;
      continue;
    }

    venues.push({
      title: clean(v.title),
      slug: v.slug ?? '',
      lat,
      lon,
      address: joinAddress(v.address1, v.address2),
      postcode: clean(v.postCode),
    });
  }

  if (unplaced) log(`  ${unplaced} venue(s) have no usable position and won't appear on the map`);
  return venues;
}

/**
 * Expand every performance into a row tagged with the Fringe day it belongs to.
 *
 * An event's `performances` list covers its whole run, so this is also what
 * assigns each row to a day. Emitted once per performance, so callers that need
 * every day can bucket in a single pass.
 */
function* expand(events, { includeCancelled = false, dayStart = '06:00' } = {}) {
  const cutoff = toMinutes(dayStart);
  const seen = new Set();

  for (const ev of events) {
    const venue = ev.venues?.[0]?.title ?? ev.spaces?.[0]?.venueName ?? '';
    const space = ev.spaces?.[0]?.title ?? '';

    for (const perf of ev.performances ?? []) {
      if (!perf.dateTime) continue;
      if (perf.cancelled && !includeCancelled) continue;

      // Two keys: the performance id, plus the slot itself. Some shows come back
      // under two event ids sharing a slug, which the id alone doesn't catch.
      const slot = `${perf.dateTime}|${ev.slug ?? ev.id}|${space}`;
      const key = perf.id != null ? `id:${perf.id}` : slot;
      if (seen.has(key) || seen.has(slot)) continue;
      seen.add(key);
      seen.add(slot);

      const { date, time } = londonParts(perf.dateTime);
      const minutes = toMinutes(time);
      const late = minutes < cutoff;

      yield {
        // A 01:30 show is the tail of the previous evening's programme, not the
        // start of the morning, so it belongs to the day before.
        day: late ? addDays(date, -1) : date,
        sortMinutes: late ? minutes + 1440 : minutes,
        row: {
          time,
          dateTime: perf.dateTime,
          title: clean(ev.title),
          genre: ev.genre,
          venue: clean(venue),
          space: clean(space),
          duration: Number(perf.duration || ev.duration) || null,
          presentedBy: clean(ev.presentedBy),
          ageRestriction: formatAge(ev.ageRestriction),
          priceType: ev.priceType ?? '',
          free: !!ev.freeTicketed || /^FREE_/.test(perf.ticketStatus ?? ''),
          cancelled: !!perf.cancelled,
          ticketStatus: perf.ticketStatus ?? '',
          url: ev.slug ? `https://www.edfringe.com/tickets/whats-on/${ev.slug}` : '',
          eventId: ev.id,
          performanceId: perf.id,
        },
      };
    }
  }
}

const bySortOrder = (a, b) => a.sortMinutes - b.sortMinutes || a.row.title.localeCompare(b.row.title);

/** One row per performance on `date`, sorted by start time. */
export function performancesOn(events, date, options = {}) {
  return [...expand(events, options)]
    .filter((x) => x.day === date)
    .sort(bySortOrder)
    .map((x) => x.row);
}

/** The API reports age limits as spelled-out enums, e.g. SIXTEEN -> "16+". */
const AGE_WORDS = {
  ZERO: 0, ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5, SIX: 6, SEVEN: 7,
  EIGHT: 8, NINE: 9, TEN: 10, ELEVEN: 11, TWELVE: 12, THIRTEEN: 13,
  FOURTEEN: 14, FIFTEEN: 15, SIXTEEN: 16, SEVENTEEN: 17, EIGHTEEN: 18,
};

function formatAge(value) {
  if (!value) return '';
  const n = AGE_WORDS[String(value).toUpperCase()];
  return n === undefined ? String(value) : n === 0 ? '' : `${n}+`;
}

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** Calendar arithmetic on a YYYY-MM-DD string, immune to DST and epoch maths. */
export function addDays(date, delta) {
  const [y, m, d] = date.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + delta));
  return shifted.toISOString().slice(0, 10);
}

/** Upstream text arrives with stray whitespace and non-breaking spaces. */
const clean = (value) =>
  String(value ?? '')
    .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Bucket every performance by Fringe day.
 * Returns a Map of YYYY-MM-DD -> rows, each list sorted by start time.
 */
export function performancesByDate(events, options = {}) {
  const buckets = new Map();

  for (const entry of expand(events, options)) {
    if (!buckets.has(entry.day)) buckets.set(entry.day, []);
    buckets.get(entry.day).push(entry);
  }

  return new Map(
    [...buckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, entries]) => [day, entries.sort(bySortOrder).map((x) => x.row)]),
  );
}

/** Parse a HH:MM time of day into minutes, rejecting anything malformed. */
export function parseClock(value, label) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
    throw new Error(`Invalid ${label} "${value}". Use HH:MM, e.g. 18:00.`);
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * Match rows against a window on the Fringe clock rather than the raw string.
 *
 * Comparing "09:30" >= "9:00" as text is false, and a raw clock makes a
 * late-night window inexpressible. Rotating both ends the same way the sort does
 * fixes both: `--after 20:00 --before 02:00` spans midnight as you'd expect, and
 * `--after 18:00` keeps the 01:00 shows that belong to that evening.
 */
function inWindow(after, before) {
  const cutoff = toMinutes('06:00');
  const rotate = (m) => (m < cutoff ? m + 1440 : m);
  const from = after ? rotate(parseClock(after, '--after')) : -Infinity;
  const to = before ? rotate(parseClock(before, '--before')) : Infinity;
  return (r) => {
    const t = rotate(toMinutes(r.time));
    return t >= from && t <= to;
  };
}

/**
 * Statuses you can actually book online. The API has no sold-out signal at all —
 * `soldOut` and `ticketsAvailable` are returned but never populated — so
 * ticketStatus is the only real indicator of whether a slot is bookable.
 */
export const TICKET_STATUS_LABELS = {
  TICKETS_AVAILABLE: 'Tickets available',
  TWO_FOR_ONE: '2 for 1',
  PREVIEW_SHOW: 'Preview',
  FREE_TICKETED: 'Free, ticketed',
  FREE_NON_TICKETED: 'Free, just turn up',
  EVENT_SPECIFIC: 'See event details',
  NO_ALLOCATION_CONTACT_VENUE: 'Contact venue',
  CANCELLED: 'Cancelled',
};

export const BOOKABLE_STATUSES = new Set([
  'TICKETS_AVAILABLE',
  'TWO_FOR_ONE',
  'PREVIEW_SHOW',
  'FREE_TICKETED',
  'EVENT_SPECIFIC',
]);

/** Apply the post-fetch filters the API doesn't express directly. */
export function applyFilters(rows, { venue, after, before, bookableOnly, freeOnly } = {}) {
  let out = rows;
  if (venue) {
    const needle = venue.toLowerCase();
    out = out.filter(
      (r) => r.venue.toLowerCase().includes(needle) || r.space.toLowerCase().includes(needle),
    );
  }
  if (after || before) out = out.filter(inWindow(after, before));
  if (bookableOnly) out = out.filter((r) => BOOKABLE_STATUSES.has(r.ticketStatus));
  if (freeOnly) out = out.filter((r) => r.free);
  return out;
}
