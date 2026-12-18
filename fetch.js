#!/usr/bin/env node

'use strict';

const https = require('https');
const fs    = require('fs');
const path  = require('path');

// ─── Load .env for local development ─────────────────────────────────────────
// In GitHub Actions, set LETTERBOXD_USERNAME as a repository variable instead.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  fs.readFileSync(envFile, 'utf8')
    .split(/\r?\n/)
    .forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) return;
      const key   = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      // Only set if not already defined in the environment
      if (key && !(key in process.env)) {
        process.env[key] = value;
      }
    });
}

// ─── Configuration ────────────────────────────────────────────────────────────
const USERNAME    = process.env.LETTERBOXD_USERNAME;
const OUTPUT_FILE = path.join(__dirname, 'letterboxd.json');
const HISTORY_FILE = path.join(__dirname, 'letterboxd-history.json');
const RECENT_COUNT = 5;
const MONTH_LABELS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];
const WEEKDAY_LABELS = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
];
const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Utilities ────────────────────────────────────────────────────────────────

/** Convert a numeric Letterboxd rating (e.g. 3.5) to star glyphs (★★★½). */
function toStars(rating) {
  if (rating == null || rating === '') return '';
  const n = parseFloat(rating);
  if (Number.isNaN(n)) return '';
  return '★'.repeat(Math.floor(n)) + (n % 1 >= 0.5 ? '½' : '');
}

/**
 * Extract the inner text of a named XML element from a block of XML.
 * Handles namespaced tags such as letterboxd:watchedDate.
 * Strips any nested HTML/XML tags from the result.
 */
function xmlText(block, tag) {
  const escaped = tag.replace(/:/g, '\\:');
  const re = new RegExp(
    `<${escaped}[^>]*>([\\s\\S]*?)<\\/${escaped}>`,
    'i'
  );
  const m = block.match(re);
  return m ? m[1].replace(/<[^>]+>/g, '').trim() : '';
}

/**
 * Perform an HTTPS GET, following a single redirect if needed.
 * Resolves with the full response body as a UTF-8 string.
 */
function httpGet(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) {
      return reject(new Error('Too many redirects'));
    }
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'trmnl-letterboxd/1.0' } },
      res => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          const location = res.headers.location;
          res.resume(); // discard body
          return httpGet(location, redirectsLeft - 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.on('error', reject);
  });
}

// ─── Validate username to prevent SSRF via path traversal ────────────────────
function validateUsername(username) {
  if (!/^[a-zA-Z0-9_-]{1,50}$/.test(username)) {
    throw new Error(
      `Invalid LETTERBOXD_USERNAME: "${username}". ` +
      'Only letters, numbers, hyphens, and underscores are allowed.'
    );
  }
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function parseFeed(xml) {
  if (!/<rss(?:\s|>)/i.test(xml) || !/<\/rss\s*>/i.test(xml)) {
    throw new Error('Invalid RSS feed');
  }
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  const films = [];
  let m;

  while ((m = itemRe.exec(xml)) !== null) {
    const block = m[1];

    // letterboxd:watchedDate is only present on diary entries
    const watchedDate = xmlText(block, 'letterboxd:watchedDate');
    if (!watchedDate) continue;

    const id = xmlText(block, 'guid');
    // Prefer the dedicated namespace fields; fall back to parsing <title>
    const title =
      xmlText(block, 'letterboxd:filmTitle') ||
      xmlText(block, 'title')
        .replace(/,\s*\d{4}\s*[-–].*$/, '')
        .trim();

    const ratingRaw = xmlText(block, 'letterboxd:memberRating');
    const rating = toStars(ratingRaw);

    if (!id || !title || !validDate(watchedDate)) {
      throw new Error('RSS diary entry is missing a valid GUID, title or watched date');
    }
    films.push({ id, title, rating, date: watchedDate });
  }
  return films;
}

function mergeFilms(previous, incoming) {
  const films = new Map();
  for (const film of incoming) {
    if (films.has(film.id)) throw new Error(`Duplicate RSS GUID: ${film.id}`);
    films.set(film.id, film);
  }
  for (const film of previous) {
    if (!films.has(film.id)) films.set(film.id, film);
  }
  return [...films.values()].sort((a, b) => b.date.localeCompare(a.date));
}

function readHistory(filename, username) {
  if (!fs.existsSync(filename)) return [];
  const history = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (!history || typeof history.username !== 'string' ||
      history.username.toLowerCase() !== username.toLowerCase() ||
      !Array.isArray(history.films)) {
    throw new Error('History file is invalid or belongs to a different username');
  }
  const ids = new Set();
  for (const film of history.films) {
    if (!film || typeof film.id !== 'string' || !film.id ||
        typeof film.title !== 'string' || !film.title ||
        typeof film.rating !== 'string' || typeof film.date !== 'string' ||
        !validDate(film.date) || ids.has(film.id)) {
      throw new Error('History file contains an invalid or duplicate diary entry');
    }
    ids.add(film.id);
  }
  return history.films;
}

function buildRecords(yearFilms, monthlyCounts) {
  const dayNumbers = [...new Set(yearFilms.map(film => film.date))]
    .sort()
    .map(date => Date.parse(`${date}T00:00:00Z`) / DAY_MS);

  let longestGap    = 0;
  let longestStreak = dayNumbers.length ? 1 : 0;
  let streak        = 1;
  for (let i = 1; i < dayNumbers.length; i++) {
    const diff = dayNumbers[i] - dayNumbers[i - 1];
    longestGap = Math.max(longestGap, diff);
    streak = diff === 1 ? streak + 1 : 1;
    longestStreak = Math.max(longestStreak, streak);
  }

  const weekdayCounts = Array(7).fill(0);
  for (const film of yearFilms) {
    weekdayCounts[new Date(`${film.date}T00:00:00Z`).getUTCDay()]++;
  }

  // Ties resolve to the earliest month, or the first weekday (Sunday first)
  const busiest = (counts, labels) => {
    const count = Math.max(...counts);
    return count > 0 ? { label: labels[counts.indexOf(count)], count } : null;
  };

  return {
    longest_gap_days:    longestGap,
    longest_streak_days: longestStreak,
    busiest_month:       busiest(monthlyCounts, MONTH_LABELS),
    busiest_weekday:     busiest(weekdayCounts, WEEKDAY_LABELS),
  };
}

function buildOutput(allFilms, now) {
  const currentYear   = now.getUTCFullYear();
  const monthlyCounts = Array(12).fill(0);
  const yearFilms     = [];

  for (const film of allFilms) {
    const d = new Date(`${film.date}T00:00:00Z`);
    if (d.getUTCFullYear() !== currentYear) continue;
    monthlyCounts[d.getUTCMonth()]++;
    yearFilms.push(film);
  }

  // ── Build output ───────────────────────────────────────────────────────────
  yearFilms.sort((a, b) => b.date.localeCompare(a.date));
  const recentFilms = yearFilms
    .slice(0, RECENT_COUNT)
    .map(({ title, rating }) => ({ title, rating }));

  const totalYear  = monthlyCounts.reduce((a, b) => a + b, 0);
  // Guard against an empty year so we never divide by zero
  const maxMonthly = Math.max(...monthlyCounts, 1);

  const months = MONTH_LABELS.map((label, i) => ({
    label,
    count:      monthlyCounts[i],
    height_pct: Math.round((monthlyCounts[i] / maxMonthly) * 100),
  }));

  return {
    year:         currentYear,
    total_year:   totalYear,
    max_monthly:  maxMonthly,
    months,
    records:      buildRecords(yearFilms, monthlyCounts),
    recent_films: recentFilms,
    updated_at:   now.toISOString(),
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  if (!USERNAME) {
    throw new Error(
      'LETTERBOXD_USERNAME is not set.\n' +
      'Add it to a .env file or set it as an environment variable.'
    );
  }

  validateUsername(USERNAME);
  const previous = readHistory(HISTORY_FILE, USERNAME);
  const feedUrl = `https://letterboxd.com/${USERNAME}/rss/`;
  console.log(`Fetching ${feedUrl} …`);

  const xml = await httpGet(feedUrl);
  const films = mergeFilms(previous, parseFeed(xml));
  const output = buildOutput(films, new Date());

  fs.writeFileSync(HISTORY_FILE, JSON.stringify({ username: USERNAME, films }, null, 2), 'utf8');
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(output, null, 2), 'utf8');
  console.log(`Written → ${HISTORY_FILE}`);
  console.log(`Written → ${OUTPUT_FILE}`);
  console.log(`${output.year}: ${output.total_year} film(s) logged.`);
}

if (require.main === module) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { buildOutput, mergeFilms, parseFeed, readHistory };
