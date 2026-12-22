/**
 * Checks tournament end dates against Wikipedia and corrects any mismatches.
 *
 * Only checks tournaments that are either currently in progress or ending within
 * the next LOOKAHEAD_DAYS days — Wikipedia pages don't exist yet for far-future
 * tournaments, and past tournaments were already verified manually.
 *
 * Run manually:   node scripts/fixDates.js
 * Run automatically: via ~/Library/LaunchAgents/com.tennis.calendar.weeklyupdate.plist (every Sunday 9am)
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { updateGistContent, fetchGistFiles } from './updateGist.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_PATH = path.join(__dirname, '../data/tournaments.json');
const UA = 'TennisCalendar/1.0 (https://github.com/abhinavp403/tennis-calendar; noreply@github.com) node-fetch';

// Only check tournaments ending within this many days from today.
// Overridable so a full-season audit can sweep everything:
//   SKIP_GIST_PUSH=1 LOOKBACK_DAYS=400 node scripts/fixDates.js
const LOOKAHEAD_DAYS = Number(process.env.LOOKAHEAD_DAYS ?? 14);

// Also re-check tournaments that have *just* ended. A rain delay pushes the
// final past the scheduled end date (e.g. the 2026 DC Open finals slipped from
// Sun 2 Aug to Mon 3 Aug), and without this the stored date is already in the
// past by the time Wikipedia is updated, so it could never be corrected.
const LOOKBACK_DAYS = Number(process.env.LOOKBACK_DAYS ?? 3);

// Delay between Wikipedia API calls to avoid rate limiting (ms)
const REQUEST_DELAY = 600;

const MONTHS = {
  january: '01', february: '02', march: '03', april: '04',
  may: '05', june: '06', july: '07', august: '08',
  september: '09', october: '10', november: '11', december: '12',
};
const MONTH_PATTERN = Object.keys(MONTHS).join('|');

/**
 * Some tournaments use a different name on Wikipedia than in our data.
 * Keys are substrings of tournament.name (lowercase), values are the Wikipedia title prefix.
 */
const WIKI_NAME_MAP = {
  // Grand Slam / Masters
  'roland garros': 'French Open',
  'italian open': "Internazionali BNL d'Italia",
  'internazionali bnl': "Internazionali BNL d'Italia",
  'madrid open': 'Mutua Madrid Open',
  'canadian open': 'National Bank Open',
  'washington open': 'Mubadala Citi DC Open',
  'cincinnat': 'Cincinnati Open',
  'paris masters': 'Paris Masters',
  'shanghai masters': 'Shanghai Masters',
  'china open': 'China Open',
  'queen\'s club': "Queen's Club Championships",
  'libéma open': 'Libéma Open',
  'eastbourne international': 'Eastbourne Open',

  // Renamed Priority 1 events
  'berlin open': 'Berlin Tennis Open',
  'boss open': 'BOSS Open',
  'porsche tennis': 'Porsche Tennis Grand Prix',
  'tokyo open': 'Japan Open Tennis Championships',
  'osaka open': "Japan Women's Open",

  // Renamed Priority 2 events
  'acapulco open': 'Mexican Open',
  'bucharest open': 'Țiriac Open',
  'buenos aires open': 'Argentina Open',
  'santiago open': 'Chile Open',
  'båstad open': 'Swedish Open',
  'gstaad open': 'Swiss Open Gstaad',
  'brussels open': 'European Open',
  'bmw open': 'BMW Open',
  'vienna open': 'Erste Bank Open',
  'swiss indoors': 'Swiss Indoors',

  // Tour-specific (different Wikipedia pages per tour)
  'morocco open': { atp: 'Grand Prix Hassan II', wta: 'Grand Prix SAR La Princesse Lalla Meryem' },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function wikiApiGet(params) {
  const url = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({ format: 'json', ...params });
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  const text = await res.text();
  if (text.trimStart().startsWith('<')) throw new Error('Wikipedia returned HTML (possibly rate limited)');
  return JSON.parse(text);
}

async function searchWikipedia(query) {
  const data = await wikiApiGet({ action: 'query', list: 'search', srsearch: query, srlimit: '5' });
  return data.query?.search ?? [];
}

async function getWikitext(title) {
  const data = await wikiApiGet({ action: 'query', titles: title, prop: 'revisions', rvprop: 'content', rvslots: 'main', redirects: '1' });
  const page = Object.values(data.query?.pages ?? {})[0];
  return page?.revisions?.[0]?.slots?.main?.['*'] ?? '';
}

/**
 * Parses a single (not range) date — "21 September 2026", "16 May 2026",
 * "September 21, 2026", "2026-09-21" — into ISO. This is what a singles
 * subpage's `date` field holds: the day the final was played.
 *
 * The `(?!\d)` guards stop a citation's "January 2025" from reading as day 20.
 */
function parseSingleDate(dateStr, year) {
  dateStr = dateStr.replace(/\{\{.*?\}\}/g, '').replace(/\[\[|\]\]/g, '').split('|')[0].trim();

  let m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  m = dateStr.match(new RegExp(`^(\\d{1,2})(?!\\d)\\s+(${MONTH_PATTERN})`, 'i'));
  if (m) return `${year}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;

  m = dateStr.match(new RegExp(`^(${MONTH_PATTERN})\\s+(\\d{1,2})(?!\\d)`, 'i'));
  if (m) return `${year}-${MONTHS[m[1].toLowerCase()]}-${m[2].padStart(2, '0')}`;

  return null;
}

/**
 * The singles final's date, from the per-tour subpage of an event article.
 *
 * This is the only trustworthy source for our `end` field, which means *that
 * tour's singles final day*. The parent page's date range does not:
 *   - it ends on the DOUBLES final, often a day later (2026 Berlin Tennis Open
 *     reads "15–22 June"; the singles final was the 21st), and
 *   - on a combined ATP/WTA page it ends on the MEN'S final, so copying it onto
 *     a WTA entry pushes it a day late (2026 Miami: WTA Mar 28, ATP Mar 29).
 *
 * Returns null when no subpage carries a date — the caller then leaves the
 * stored date alone, because a wrong correction is worse than none.
 */
async function getSinglesFinalDate(articleTitle, tour, year) {
  const suffixes = tour === 'atp'
    ? ["– Men's singles", '– Singles']
    : ["– Women's singles", '– Singles'];

  for (const suffix of suffixes) {
    await sleep(REQUEST_DELAY);
    const wikitext = await getWikitext(`${articleTitle} ${suffix}`);
    if (!wikitext) continue;
    // Only the infobox at the top, and only a line that *starts* the field:
    // `{{cite web|...|date=...}}` inside a reference is a publication date, not
    // the final's, and several of these subpages carry no infobox date at all.
    const head = wikitext.split('\n').slice(0, 40);
    const line = head.find(l => /^\s*\|\s*date\s*=/i.test(l));
    if (!line) continue;
    const parsed = parseSingleDate(line.split('=').slice(1).join('=').trim(), year);
    if (parsed) return { date: parsed, source: `${articleTitle} ${suffix}` };
  }
  return null;
}

/** A date can only end this tournament if it falls 0–21 days after its start. */
function isPlausibleEnd(date, tournament) {
  const days = (new Date(date) - new Date(tournament.start)) / (1000 * 60 * 60 * 24);
  return days >= 0 && days <= 21;
}

/**
 * Sanity checks:
 * 1. End date must be 0–21 days after the tournament start (max realistic tournament length).
 * 2. The Wikipedia article title must share at least one significant word with the tournament name.
 */
function isValidMatch(correctEnd, tournament, wikiTitle) {
  const end = new Date(correctEnd);
  const start = new Date(tournament.start);
  const diffDays = (end - start) / (1000 * 60 * 60 * 24);
  if (diffDays < 0 || diffDays > 21) return false;

  // Title word overlap check — ignore short/common words
  const stopWords = new Set(['the', 'open', 'of', 'de', 'la', 'le', 'and', 'international', 'tennis', 'championships', 'masters', 'grand', 'prix']);
  const titleWords = wikiTitle.toLowerCase().replace(/\d{4}/g, '').split(/\W+/).filter(w => w.length > 2 && !stopWords.has(w));
  const nameWords  = tournament.name.toLowerCase().split(/\W+/).filter(w => w.length > 2 && !stopWords.has(w));

  // Names made only of short tokens and stop words ("SP Open") leave nothing to
  // compare, which used to reject every match — including correct ones, so a
  // rain-delayed final could never be corrected. Compare the whole name instead.
  if (titleWords.length === 0 || nameWords.length === 0) {
    const norm = s => s.toLowerCase().replace(/\d{4}/g, '').replace(/\W+/g, ' ').trim();
    const t = norm(wikiTitle), n = norm(tournament.name);
    return t === n || t.includes(n) || n.includes(t);
  }

  return titleWords.some(w => nameWords.some(n => n.includes(w) || w.includes(n)));
}

function getWikiSearchName(tournament, tour) {
  const lower = tournament.name.toLowerCase();
  for (const [key, mapped] of Object.entries(WIKI_NAME_MAP)) {
    if (lower.includes(key)) {
      if (typeof mapped === 'string') return mapped;
      return mapped[tour] || tournament.name;
    }
  }
  return tournament.name;
}

async function checkTournamentDate(tournament, tour) {
  const year = tournament.start.slice(0, 4);
  const searchName = getWikiSearchName(tournament, tour);
  const usedMapping = searchName !== tournament.name;
  const queries = [
    `${year} ${searchName} tennis`,
    `${year} ${searchName}`,
  ];

  for (const query of queries) {
    await sleep(REQUEST_DELAY);
    const results = await searchWikipedia(query);
    const candidate = results.find(r => r.title.includes(year) && !r.title.includes(' – '));
    if (!candidate) continue;

    await sleep(REQUEST_DELAY);
    const wikitext = await getWikitext(candidate.title);
    if (!wikitext) continue;

    // Only the singles subpage is trusted — see getSinglesFinalDate. The parent
    // article's range is deliberately NOT used as a fallback: it ends on the
    // doubles final (or the men's final on a combined page), so it would push
    // correct dates a day late.
    const singles = await getSinglesFinalDate(candidate.title, tour, year);
    if (!singles) {
      console.log(`  – No singles final date on "${candidate.title}" subpages — leaving ${tournament.end} alone`);
      return null;
    }
    const correctEnd = singles.date;
    const source = singles.source;
    if (!isPlausibleEnd(correctEnd, tournament)) continue;

    // Skip title-overlap check for manually mapped tournaments — the mapping is authoritative
    if (!usedMapping && !isValidMatch(correctEnd, tournament, candidate.title)) {
      console.log(`  ⚠ Rejected "${candidate.title}" (date ${correctEnd} implausible or title mismatch)`);
      continue;
    }

    // Still enforce date plausibility even for mapped tournaments
    const end = new Date(correctEnd);
    const start = new Date(tournament.start);
    const diffDays = (end - start) / (1000 * 60 * 60 * 24);
    if (diffDays < 0 || diffDays > 21) {
      console.log(`  ⚠ Rejected "${candidate.title}" (date ${correctEnd} out of range for start ${tournament.start})`);
      continue;
    }

    return { correctEnd, source };
  }
  return null;
}

export async function fixTournamentDates(dataPath = DATA_PATH) {
  // Local cache when present (Electron app), else the live Gist (CLI / launchd).
  const localAvailable = dataPath && existsSync(dataPath);
  const data = localAvailable
    ? JSON.parse(readFileSync(dataPath, 'utf-8'))
    : (await fetchGistFiles(['tournaments.json']))['tournaments.json'];

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = today.toISOString().slice(0, 10);
  const cutoff = new Date(today);
  cutoff.setDate(cutoff.getDate() + LOOKAHEAD_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  const lookback = new Date(today);
  lookback.setDate(lookback.getDate() - LOOKBACK_DAYS);
  const lookbackStr = lookback.toISOString().slice(0, 10);

  console.log(`Checking tournaments ending between ${lookbackStr} and ${cutoffStr}...\n`);

  let updated = false;

  for (const tour of ['atp', 'wta']) {
    for (const tournament of data[tour]) {
      // Skip long-past tournaments and those ending too far in the future. The
      // lookback keeps just-finished events in scope so a rain-delayed finish
      // still gets corrected.
      if (tournament.end < lookbackStr || tournament.end > cutoffStr) continue;
      // Team events and exhibitions have no singles final subpage, which is what
      // this check reads.
      if (tournament.level === 'team' || tournament.level === 'exhibition') continue;

      console.log(`Checking: ${tour.toUpperCase()} ${tournament.name} (current end: ${tournament.end})`);
      try {
        const result = await checkTournamentDate(tournament, tour);
        if (!result) {
          console.log(`  ✗ Could not find date on Wikipedia`);
          continue;
        }
        if (result.correctEnd !== tournament.end) {
          console.log(`  ✓ Corrected: ${tournament.end} → ${result.correctEnd} (from "${result.source}")`);
          tournament.end = result.correctEnd;
          updated = true;
        } else {
          console.log(`  ✓ Date correct: ${tournament.end}`);
        }
      } catch (err) {
        console.error(`  Error checking ${tournament.name}:`, err.message);
      }
    }
  }

  if (updated) {
    const content = JSON.stringify(data, null, 2) + '\n';
    if (localAvailable) writeFileSync(dataPath, content); // refresh the app's cache
    console.log('\ntournaments.json updated with corrected dates.');
    await updateGistContent({ 'tournaments.json': content });
  } else {
    console.log('\nAll dates verified — no changes needed.');
  }

  return updated;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  fixTournamentDates().catch(console.error);
}
