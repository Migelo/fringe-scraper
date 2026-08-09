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
 */
import { parseArgs } from 'node:util';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GENRES,
  fetchEvents,
  londonParts,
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
  if (r.soldOut) out.soldOut = true;
  if (r.cancelled) out.cancelled = true;
  if (r.free) out.free = true;
  if (r.ticketStatus === 'TWO_FOR_ONE') out.ticketStatus = r.ticketStatus;
  return out;
}

function datesToScrape({ date, days }) {
  if (date) return [resolveDate(date)];
  const start = new Date();
  return Array.from({ length: days }, (_, i) =>
    londonParts(new Date(start.getTime() + i * 86400000).toISOString()).date,
  );
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      date: { type: 'string', short: 'd' },
      days: { type: 'string', default: '1' },
      genres: { type: 'string', short: 'g' },
      all: { type: 'boolean' },
      headless: { type: 'boolean' },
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
    if (args.all) {
      // One unfiltered pass returns every event with its complete run, so the
      // whole festival can be bucketed by date without re-querying per day.
      log('\nScraping the whole festival in a single pass...');
      const events = await fetchEvents({ genres, session, log });
      for (const [date, rows] of performancesByDate(events)) write(date, rows.map(slim));
    } else {
      for (const date of dates) {
        log(`\nScraping ${date}...`);
        const events = await fetchEvents({ date, genres, session, log });
        write(date, performancesOn(events, date).map(slim));
      }
    }
  } finally {
    await session.close();
  }

  // Drop date files from earlier runs so the site never links to stale days.
  const keep = new Set([...summary.map((d) => `${d.date}.json`), 'index.json']);
  for (const file of readdirSync(DATA_DIR)) {
    if (file.endsWith('.json') && !keep.has(file)) {
      rmSync(join(DATA_DIR, file));
      log(`  removed stale docs/data/${file}`);
    }
  }

  // The genre list drives the site's dropdown; restrict it to what was scraped.
  const genreList = Object.entries(GENRES)
    .filter(([value]) => !genres.length || genres.includes(value))
    .map(([value, label]) => ({ value, label }));

  writeFileSync(
    join(DATA_DIR, 'index.json'),
    JSON.stringify(
      { generatedAt: new Date().toISOString(), dates: summary, genres: genreList },
      null,
      2,
    ),
  );
  log(`\nWrote docs/data/index.json (${summary.length} date${summary.length === 1 ? '' : 's'})`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
