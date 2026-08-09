#!/usr/bin/env node
/**
 * Scrape one or more dates and write the JSON files the GitHub Pages site reads.
 *
 * Usage:
 *   node src/export-site.js                     # today
 *   node src/export-site.js --all               # the entire festival, one pass
 *   node src/export-site.js --days 7            # today plus the next 6 days
 *   node src/export-site.js --date 2026-08-12
 *   node src/export-site.js --days 3 --genres COMEDY
 *   node src/export-site.js --venues-only        # just refresh map positions
 */
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GENRES,
  fetchEvents,
  fetchVenues,
  addDays,
  londonToday,
  openSession,
  performancesByDate,
  performancesOn,
  resolveDate,
} from './fringe.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'docs', 'data');

/** Keep the payload small — this ships to browsers on every page load. */
function slim(r) {
  const out = {
    time: r.time,
    title: r.title,
    genre: r.genre,
    venue: r.venue,
    url: r.url,
  };
  if (r.space && r.space !== r.venue) out.space = r.space;
  if (r.duration) out.duration = r.duration;
  if (r.presentedBy) out.presentedBy = r.presentedBy;
  if (r.ageRestriction) out.ageRestriction = r.ageRestriction;
  if (r.free) out.free = true;
  // Most rows are plain TICKETS_AVAILABLE; only ship the ones that say something.
  if (r.ticketStatus && r.ticketStatus !== 'TICKETS_AVAILABLE') out.ticketStatus = r.ticketStatus;
  return out;
}

/** The published index, or empty scaffolding on a first run. */
function readIndex() {
  try {
    const j = JSON.parse(readFileSync(join(DATA_DIR, 'index.json'), 'utf8'));
    return { dates: j.dates ?? [], genres: j.genres ?? [] };
  } catch {
    return { dates: [], genres: [] };
  }
}

function datesToScrape({ date, days }) {
  if (date) return [resolveDate(date)];
  if (!Number.isInteger(days) || days < 1) {
    throw new Error('Invalid --days. Use a positive whole number.');
  }
  const today = londonToday();
  return Array.from({ length: days }, (_, i) => addDays(today, i));
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      date: { type: 'string', short: 'd' },
      days: { type: 'string', default: '1' },
      genres: { type: 'string', short: 'g' },
      all: { type: 'boolean' },
      headless: { type: 'boolean' },
      'allow-partial': { type: 'boolean' },
      'venues-only': { type: 'boolean' },
    },
  });

  const genres = (args.genres ?? '')
    .split(',')
    .map((g) => g.trim().toUpperCase())
    .filter(Boolean);

  for (const g of genres) {
    if (!(g in GENRES)) throw new Error(`Unknown genre "${g}".`);
  }

  const dates = datesToScrape({ date: args.date, days: Number(args.days) });
  const log = (m) => process.stderr.write(m + '\n');

  mkdirSync(DATA_DIR, { recursive: true });

  const session = await openSession({ headless: args.headless, log });
  const summary = [];

  const write = (date, rows) => {
    writeFileSync(
      join(DATA_DIR, `${date}.json`),
      JSON.stringify({ date, generatedAt: new Date().toISOString(), performances: rows }),
    );
    log(`  wrote ${rows.length} performances to docs/data/${date}.json`);
    summary.push({ date, count: rows.length });
  };

  try {
    // One request, and positions barely change, but it keeps the map in step
    // with any venue that appears mid-festival.
    log('\nFetching venue positions...');
    const venues = await fetchVenues({ session, log });
    writeFileSync(
      join(DATA_DIR, 'venues.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), venues }),
    );
    log(`  wrote ${venues.length} venues to docs/data/venues.json`);
    if (args['venues-only']) return;

    if (args.all) {
      // One unfiltered pass returns every event with its complete run, so the
      // whole festival can be bucketed by date without re-querying per day.
      log('\nScraping the whole festival in a single pass...');
      const events = await fetchEvents({ genres, allowPartial: args['allow-partial'], session, log });
      for (const [date, rows] of performancesByDate(events)) write(date, rows.map(slim));
    } else {
      for (const date of dates) {
        log(`\nScraping ${date}...`);
        const events = await fetchEvents({ date, genres, allowPartial: args['allow-partial'], session, log });
        write(date, performancesOn(events, date).map(slim));
      }
    }
  } finally {
    await session.close();
  }

  // Only a full pass knows the complete set of dates. A partial run (--days or
  // --date) refreshes a slice, so it must merge into what is already published
  // rather than treat every other date as stale and delete it.
  const previous = readIndex();
  let indexDates = summary;

  if (args.all) {
    const keep = new Set([...summary.map((d) => `${d.date}.json`), 'index.json', 'venues.json']);
    for (const file of readdirSync(DATA_DIR)) {
      if (file.endsWith('.json') && !keep.has(file)) {
        rmSync(join(DATA_DIR, file));
        log(`  removed stale docs/data/${file}`);
      }
    }
  } else {
    const merged = new Map(previous.dates.map((d) => [d.date, d]));
    for (const d of summary) merged.set(d.date, d);
    indexDates = [...merged.values()]
      .filter((d) => existsSync(join(DATA_DIR, `${d.date}.json`)))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  // The genre list drives the site's dropdown. A partial run must not narrow it
  // to this run's genres when other dates still hold the full set.
  const scraped = Object.entries(GENRES)
    .filter(([value]) => !genres.length || genres.includes(value))
    .map(([value, label]) => ({ value, label }));
  const genreList =
    args.all || !previous.genres.length
      ? scraped
      : [...new Map([...previous.genres, ...scraped].map((g) => [g.value, g])).values()];

  writeFileSync(
    join(DATA_DIR, 'index.json'),
    JSON.stringify(
      { generatedAt: new Date().toISOString(), dates: indexDates, genres: genreList },
      null,
      2,
    ),
  );
  log(`\nWrote docs/data/index.json (${indexDates.length} date${indexDates.length === 1 ? '' : 's'})`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
