#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import {
  GENRES,
  applyFilters,
  fetchEvents,
  openSession,
  performancesOn,
  resolveDate,
} from './fringe.js';

const USAGE = `
fringe - scrape Edinburgh Fringe listings, sorted by show time

Usage:
  node src/cli.js [options]

Options:
  -d, --date <date>      Date to list: YYYY-MM-DD, today, tomorrow, yesterday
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
  -h, --help             Show this help

Genres: ${Object.keys(GENRES).join(', ')}

Examples:
  node src/cli.js --genres COMEDY --date today
  node src/cli.js -g COMEDY --after 18:00 --bookable -f csv -o comedy.csv
  node src/cli.js -g COMEDY,THEATRE -d 2026-08-12 -v Pleasance
`;

function parse() {
  const { values } = parseArgs({
    options: {
      date: { type: 'string', short: 'd' },
      genres: { type: 'string', short: 'g' },
      keyword: { type: 'string', short: 'k' },
      venue: { type: 'string', short: 'v' },
      after: { type: 'string' },
      before: { type: 'string' },
      bookable: { type: 'boolean' },
      free: { type: 'boolean' },
      format: { type: 'string', short: 'f', default: 'table' },
      out: { type: 'string', short: 'o' },
      limit: { type: 'string', short: 'l' },
      headless: { type: 'boolean' },
      'allow-partial': { type: 'boolean' },
      quiet: { type: 'boolean' },
      'list-genres': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });
  return values;
}

function toCsv(rows, date) {
  const cols = [
    'date',
    'time',
    'title',
    'venue',
    'space',
    'genre',
    'duration',
    'ticketStatus',
    'free',
    'ageRestriction',
    'presentedBy',
    'url',
  ];
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    // A leading =, +, - or @ is executed as a formula by Excel and Sheets, so
    // titles like "=Rent" must not be handed over as-is.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [
    cols.join(','),
    ...rows.map((r) => cols.map((c) => esc(c === 'date' ? date : r[c])).join(',')),
  ].join('\n');
}

function toTable(rows, date) {
  if (!rows.length) return `No performances found for ${date}.`;

  const cell = (r) => [
    r.time,
    r.title + (r.ticketStatus === 'NO_ALLOCATION_CONTACT_VENUE' ? ' [contact venue]' : ''),
    r.venue,
    r.duration ? `${r.duration}m` : '',
  ];

  const header = ['TIME', 'SHOW', 'VENUE', 'LEN'];
  const body = rows.map(cell);
  const widths = header.map((h, i) =>
    Math.min(Math.max(h.length, ...body.map((r) => r[i].length)), i === 1 ? 52 : 32),
  );
  const clip = (s, w) => (s.length > w ? s.slice(0, w - 1) + '…' : s.padEnd(w));
  const line = (cells) => cells.map((c, i) => clip(c, widths[i])).join('  ').trimEnd();

  return [
    `${rows.length} performance${rows.length === 1 ? '' : 's'} on ${date} (Edinburgh time)`,
    '',
    line(header),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...body.map(line),
  ].join('\n');
}

async function main() {
  const args = parse();

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (args['list-genres']) {
    for (const [value, label] of Object.entries(GENRES)) {
      process.stdout.write(`${value.padEnd(18)} ${label}\n`);
    }
    return;
  }

  const date = resolveDate(args.date);
  const genres = (args.genres ?? '')
    .split(',')
    .map((g) => g.trim().toUpperCase())
    .filter(Boolean);

  for (const g of genres) {
    if (!(g in GENRES)) {
      throw new Error(`Unknown genre "${g}". Run --list-genres to see valid values.`);
    }
  }

  const format = args.format.toLowerCase();
  if (!['table', 'json', 'csv'].includes(format)) {
    throw new Error(`Unknown --format "${args.format}". Use table, json, or csv.`);
  }

  const log = args.quiet ? () => {} : (m) => process.stderr.write(m + '\n');

  log(`Fringe listings for ${date}${genres.length ? ` (${genres.join(', ')})` : ''}`);

  const session = await openSession({ headless: args.headless, log });
  let events;
  try {
    events = await fetchEvents({
      date,
      genres,
      keyword: args.keyword,
      allowPartial: args['allow-partial'],
      session,
      log,
    });
  } finally {
    await session.close();
  }

  let rows = performancesOn(events, date);
  rows = applyFilters(rows, {
    venue: args.venue,
    after: args.after,
    before: args.before,
    bookableOnly: args.bookable,
    freeOnly: args.free,
  });

  if (args.limit !== undefined) {
    const limit = Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`Invalid --limit "${args.limit}". Use a positive whole number.`);
    }
    rows = rows.slice(0, limit);
  }

  const output =
    format === 'json'
      ? JSON.stringify({ date, genres, count: rows.length, performances: rows }, null, 2)
      : format === 'csv'
        ? toCsv(rows, date)
        : toTable(rows, date);

  if (args.out) {
    writeFileSync(args.out, output + '\n');
    log(`Wrote ${rows.length} rows to ${args.out}`);
  } else {
    process.stdout.write(output + '\n');
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
