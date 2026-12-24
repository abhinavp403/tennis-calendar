/**
 * Fetches missing tournament results (winner, runner_up, score) from Wikipedia
 * for any tournament whose end date has passed but lacks results in tournaments.json.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { updateGistContent, fetchGistFiles } from './updateGist.js';
import { IOC_TO_ISO2 } from '../src/utils/flags.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_PATH = path.join(__dirname, '../data/tournaments.json');
const UA = 'TennisCalendar/1.0 (https://github.com/abhinavp403/tennis-calendar; noreply@github.com) node-fetch';

/**
 * Some tournaments use a different name on Wikipedia than in our data.
 * Keys are substrings of tournament.name (lowercase), values are the Wikipedia page name.
 * Tour-specific overrides can be expressed as { atp, wta } objects.
 */
const WIKI_NAME_MAP = {
  // Grand Slam / Masters
  'roland garros': 'French Open',
  'italian open': "Internazionali BNL d'Italia",
  'madrid open': 'Mutua Madrid Open',
  'canadian open': 'National Bank Open',
  'washington open': 'Mubadala Citi DC Open',
  'croatia open': 'Croatia Open Umag',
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
  // Sponsor name on Wikipedia; searching "Vienna Open" lands on the generic
  // (undated) article instead, so the 2026 final went uncaptured.
  'vienna open': 'Erste Bank Open',
  'swiss indoors': 'Swiss Indoors',

  // Tour-specific (different Wikipedia pages per tour)
  'morocco open': { atp: 'Grand Prix Hassan II', wta: 'Grand Prix SAR La Princesse Lalla Meryem' },
};

function getWikiName(tournament, tour) {
  const name = tournament.name.toLowerCase();
  for (const [key, value] of Object.entries(WIKI_NAME_MAP)) {
    if (name.includes(key)) {
      if (typeof value === 'string') return value;
      return value[tour] || tournament.name;
    }
  }
  return tournament.name;
}

async function searchWikipedia(query) {
  const url =
    'https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
    encodeURIComponent(query) +
    '&format=json&srlimit=5';
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  const data = await res.json();
  return data.query?.search ?? [];
}

async function getWikitext(title) {
  const url =
    'https://en.wikipedia.org/w/api.php?action=query&titles=' +
    encodeURIComponent(title) +
    // redirects=1 so a mapped name that is a redirect (e.g. "Mubadala Citi DC
    // Open" → "Mubadala DC Open") resolves instead of returning nothing.
    '&prop=revisions&rvprop=content&format=json&rvslots=main&redirects=1';
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  const data = await res.json();
  const page = Object.values(data.query?.pages ?? {})[0];
  return page?.revisions?.[0]?.slots?.main?.['*'] ?? '';
}

function cleanPlayerName(raw) {
  // [[Full Name (tennis)|Display]] → Display, or [[Full Name]] → Full Name
  let name = raw
    .replace(/\s*\(tennis\)\s*/gi, '')
    .replace(/\s*\(.*?\)\s*/g, '')
    .trim();
  // Abbreviate to "F. LastName" format for consistency with existing data
  const parts = name.split(/\s+/);
  if (parts.length >= 2) {
    name = parts[0][0] + '. ' + parts.slice(1).join(' ');
  }
  return name;
}

function cleanScore(raw) {
  return raw
    .replace(/<ref[^>]*>.*?<\/ref>/gs, '')   // remove refs
    .replace(/<ref[^>]*/g, '')
    .replace(/<sup>\(([^)]+)\)<\/sup>/g, '($1)')  // <sup>(x)</sup> → (x), no double parens
    .replace(/<sup>(.*?)<\/sup>/g, '($1)')         // <sup>x</sup> → (x)
    .replace(/\{\{[Nn]owrap\|(.*?)\}\}/g, '$1') // {{Nowrap|...}}
    .replace(/\{\{[^}]+\}\}/g, '')            // remaining templates
    .replace(/\[\[[^\]]*\]\]/g, '')           // wiki links
    .replace(/[[\]]/g, '')
    .replace(/^[,\s]+/, '')                   // strip leading comma/spaces
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFromInfobox(wikitext) {
  // Parse | champ = / | champs = / | champion = and | runner = / | runner-up = from infobox
  const champMatch = wikitext.match(/\|\s*(?:champs?|champion)\s*=\s*(?:\{\{[^}]+\}\}\s*)*\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/i);
  const runnerMatch = wikitext.match(/\|\s*(?:runner|runner-up)\s*=\s*(?:\{\{[^}]+\}\}\s*)*\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/i);
  const scoreMatch = wikitext.match(/\|\s*score\s*=\s*([^\n|]+)/i);

  if (!champMatch || !runnerMatch || !scoreMatch) return null;

  const winner = cleanPlayerName(champMatch[2] || champMatch[1]);
  const runnerUp = cleanPlayerName(runnerMatch[2] || runnerMatch[1]);
  const score = cleanScore(scoreMatch[1]);

  if (!winner || !runnerUp || !score) return null;
  return { winner, runner_up: runnerUp, score };
}

function extractSinglesResult(wikitext) {
  // First try infobox (used on dedicated singles pages)
  const infoboxResult = extractFromInfobox(wikitext);
  if (infoboxResult) return infoboxResult;

  // Fall back: find the === Singles === section and parse the "def." line
  const singlesRe = /===\s*Singles\s*===/i;
  const doublesRe = /===\s*Doubles\s*===/i;
  const singlesIdx = wikitext.search(singlesRe);
  if (singlesIdx === -1) return null;

  // Slice to just the singles section (stop at Doubles section)
  const afterSingles = wikitext.slice(singlesIdx);
  const doublesIdx = afterSingles.search(doublesRe);
  const section = doublesIdx !== -1 ? afterSingles.slice(0, doublesIdx) : afterSingles.slice(0, 600);

  // Find the line with "def."
  const defLine = section.split('\n').find(l => /def\./.test(l) && l.includes('[['));
  if (!defLine) return null;

  // Extract all [[...]] wikilinks in order
  const linkRe = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
  const links = [];
  let m;
  while ((m = linkRe.exec(defLine)) !== null) {
    links.push(cleanPlayerName(m[2] || m[1]));
  }
  if (links.length < 2) return null;

  const winner = links[0];
  const runnerUp = links[1];

  // Score: everything after the last "]]" on the line
  const lastLinkEnd = defLine.lastIndexOf(']]');
  const rawScore = defLine.slice(lastLinkEnd + 2);
  const score = cleanScore(rawScore);

  if (!winner || !runnerUp || !score) return null;
  return { winner, runner_up: runnerUp, score };
}

const WIKI_API_DELAY = 500; // ms between Wikipedia API calls to avoid rate limiting
const delay = ms => new Promise(r => setTimeout(r, ms));

async function fetchResultForTournament(tournament, tour) {
  const year = tournament.start.slice(0, 4);
  const singlesLabel = tour === 'wta' ? "Women's singles" : "Men's singles";
  const wikiName = getWikiName(tournament, tour);

  // Try direct page title fetches first — more reliable than search, no false matches
  const directTitles = [
    `${year} ${wikiName} \u2013 ${singlesLabel}`,
    `${year} ${wikiName} \u2013 Singles`,
    `${year} ${wikiName}`,
  ];
  // Fallback to the local name if the mapping is wrong/missing
  if (wikiName !== tournament.name) {
    directTitles.push(
      `${year} ${tournament.name} \u2013 ${singlesLabel}`,
      `${year} ${tournament.name} \u2013 Singles`,
      `${year} ${tournament.name}`,
    );
  }

  for (const title of directTitles) {
    await delay(WIKI_API_DELAY);
    const wikitext = await getWikitext(title);
    if (!wikitext) continue;
    const result = extractSinglesResult(wikitext);
    if (result) {
      console.log(`  ✓ ${tournament.name}: ${result.winner} def. ${result.runner_up} ${result.score}`);
      return result;
    }
  }

  // Fall back to search, but validate the candidate title against the tournament's
  // *distinctive* words. Generic tennis words must not be able to validate a match
  // on their own — "open" alone once matched "2026 Zagreb Open – Men's singles" for
  // the Croatia Open and wrote a Challenger final into the ATP 250 event.
  const GENERIC_WORDS = new Set([
    'open', 'tennis', 'championships', 'championship', 'international', 'classic',
    'masters', 'cup', 'tour', 'grand', 'prix', 'trophy', 'series',
  ]);
  const nameKeywords = tournament.name.toLowerCase().split(/\s+/)
    .filter(w => w.length > 3 && !GENERIC_WORDS.has(w));
  // No distinctive word left (e.g. name is literally "Open") — refuse to guess.
  const titleMatches = r =>
    nameKeywords.length > 0 && nameKeywords.some(k => r.title.toLowerCase().includes(k));

  const searchQueries = [
    `${year} ${wikiName} ${singlesLabel}`,
    `${year} ${wikiName} tennis`,
    `${year} ${tournament.name} ${singlesLabel}`,
    `${year} ${tournament.name} tennis`,
  ];

  for (const query of searchQueries) {
    await delay(WIKI_API_DELAY);
    const results = await searchWikipedia(query);

    const candidate =
      results.find(r => r.title.includes(year) && / – /i.test(r.title) && /singles/i.test(r.title) && titleMatches(r)) ||
      results.find(r => r.title.includes(year) && !r.title.includes(' – ') && titleMatches(r));

    if (!candidate) continue;

    await delay(WIKI_API_DELAY);
    const wikitext = await getWikitext(candidate.title);
    if (!wikitext) continue;

    const result = extractSinglesResult(wikitext);
    if (result) {
      console.log(`  ✓ ${tournament.name}: ${result.winner} def. ${result.runner_up} ${result.score}`);
      return result;
    }
  }

  console.log(`  ✗ ${tournament.name}: could not find result`);
  return null;
}

// ─── Team events (Davis Cup / Billie Jean King Cup Finals) ──────────────────
//
// Won by nations, so the result is two countries and a tie score ("2–1"), not
// a singles final. Both events' Finals pages carry the deciding tie in a
// "=== Final ===" section as a box with team codes and per-team scores:
//
//   {{Davis Cup Finals box |team1=ITA |team2=ESP |score1=2 |score2=1 … }}
//   {{FedCupbox3           |team1=UKR |team2=CZE |score1=0 |score2=2 … }}

// Tennis names that differ from Intl's English country names.
const TEAM_NAME = { CZE: 'Czech Republic', GBR: 'Great Britain', TPE: 'Chinese Taipei' };
const regionName = new Intl.DisplayNames(['en'], { type: 'region' });

export function teamName(code) {
  if (TEAM_NAME[code]) return TEAM_NAME[code];
  const iso2 = IOC_TO_ISO2[code];
  return iso2 ? regionName.of(iso2) : code;
}

/** The deciding tie from a Finals page's wikitext, or null. */
export function parseFinalTie(wikitext) {
  const start = wikitext?.search(/^=+\s*Final\s*=+\s*$/m);
  if (start == null || start < 0) return null;
  const section = wikitext.slice(start).split(/^==[^=].*==\s*$/m)[0]; // up to the next level-2 heading
  const field = k => section.match(new RegExp(`\\|\\s*${k}\\s*=\\s*([^|\\n<]*)`))?.[1]?.trim();
  const [team1, team2] = [field('team1'), field('team2')];
  const [score1, score2] = [Number(field('score1')), Number(field('score2'))];
  if (!/^[A-Z]{3}$/.test(team1 ?? '') || !/^[A-Z]{3}$/.test(team2 ?? '')) return null;
  if (!Number.isInteger(score1) || !Number.isInteger(score2) || score1 === score2) return null;
  const [win, lose] = score1 > score2 ? [team1, team2] : [team2, team1];
  return {
    winner: teamName(win), runner_up: teamName(lose),
    winner_code: win, runner_up_code: lose,
    score: `${Math.max(score1, score2)}–${Math.min(score1, score2)}`,
  };
}

async function fetchTeamResult(tournament) {
  const year = tournament.end.slice(0, 4);
  // "Billie Jean King Cup finals" is lower-case on Wikipedia, "Davis Cup Finals"
  // isn't — try both (titles are case-sensitive after the first letter).
  const titles = [`${year} ${tournament.name}`, `${year} ${tournament.name.replace(/Finals$/, 'finals')}`];
  for (const title of [...new Set(titles)]) {
    const tie = parseFinalTie(await getWikitext(title));
    if (tie) return tie;
  }
  return null;
}

// ─── Exhibitions (Six Kings Slam, The Six) ──────────────────────────────────
//
// The page has no singles subpage and no "def." line, and its infobox `champ`
// can't be trusted (2026's named Sinner weeks before the event, after he'd
// withdrawn). The final is read from the results bracket instead — the RD3
// pair of {{#invoke:bracket|8TeamBracket}}, the winner marked in bold:
//
//   | RD3-team1={{flagicon|ESP}} [[Carlos Alcaraz]]       | RD3-score1-1=2 …
//   | RD3-team2='''{{flagicon|ITA}} [[Jannik Sinner]]'''  | RD3-score2-1='''6''' …

/** The final from an exhibition's bracket wikitext, or null until it's played. */
export function parseBracketFinal(wikitext) {
  // A field's value runs to the next "|" or newline, but may contain [[a|b]]
  // links and {{flagicon|ITA}} templates.
  const field = k => wikitext?.match(new RegExp(`\\|\\s*${k}\\s*=((?:\\[\\[[^\\]]*\\]\\]|\\{\\{[^}]*\\}\\}|[^|\\n])*)`))?.[1]?.trim() ?? '';
  const side = n => {
    const raw = field(`RD3-team${n}`);
    const link = raw.match(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/);
    const sets = [1, 2, 3, 4, 5]
      .map(i => field(`RD3-score${n}-${i}`).replace(/'''/g, ''))
      .filter(Boolean)
      .map(s => ({ games: Number(s.match(/^\d+/)?.[0]), sup: s.match(/<sup>([^<]*)<\/sup>/)?.[1] ?? '' }));
    return { name: link ? cleanPlayerName(link[2] || link[1]) : null, bold: raw.includes("'''"), sets };
  };
  const [a, b] = [side(1), side(2)];
  if (!a.name || !b.name || a.bold === b.bold || !a.sets.length || a.sets.length !== b.sets.length) return null;
  const [win, lose] = a.bold ? [a, b] : [b, a];
  const parts = [];
  let retired = false;
  win.sets.forEach((w, i) => {
    const l = lose.sets[i];
    if (!Number.isInteger(w.games) || !Number.isInteger(l.games)) return;
    if (/^r/i.test(w.sup) || /^r/i.test(l.sup)) retired = true;
    if (retired && w.games === 0 && l.games === 0) return; // retired before a game
    // Tie-break points belong to the side that lost the set: "7–6(4)", "6–7(5)".
    const tb = w.games < l.games ? w.sup : l.games < w.games ? l.sup : '';
    parts.push(`${w.games}–${l.games}${/^\d+$/.test(tb) && Math.abs(w.games - l.games) === 1 ? `(${tb})` : ''}`);
  });
  if (!parts.length) return null;
  return { winner: win.name, runner_up: lose.name, score: parts.join(', ') + (retired ? ' ret.' : '') };
}

// Exhibitions whose editions live as sections of one series article rather than
// on "<year> <name>" pages. The Six (WTA, Incheon) had no 2026 page; its bracket
// sits under "== 2026 Edition ==" on "The Six (tennis)" ("The Six" alone is the
// disambiguation-prone band/musical title).
const EXHIBITION_SERIES_PAGE = {
  'The Six': 'The Six (tennis)',
};

/** One edition's section of a series article: "== 2026 Edition ==" up to the next heading at its level. */
export function yearSection(wikitext, year) {
  const m = wikitext?.match(new RegExp(`^(=+)\\s*${year}\\b[^\\n]*?\\1\\s*$`, 'm'));
  if (!m) return null;
  const rest = wikitext.slice(m.index + m[0].length);
  const next = rest.search(new RegExp(`^={1,${m[1].length}}[^=]`, 'm'));
  return next < 0 ? rest : rest.slice(0, next);
}

async function fetchExhibitionResult(tournament) {
  const year = tournament.end.slice(0, 4);
  // A dedicated edition page wins once Wikipedia has one…
  for (const title of [`${year} ${tournament.name}`, `${year} ${tournament.name} (tennis)`]) {
    const result = parseBracketFinal(await getWikitext(title));
    if (result) return result;
  }
  // …otherwise only that year's section of the series article, so another
  // edition's bracket on the same page can never be read as this one's.
  const series = EXHIBITION_SERIES_PAGE[tournament.name];
  return series ? parseBracketFinal(yearSection(await getWikitext(series), year)) : null;
}

export async function fetchMissingResults(dataPath = DATA_PATH) {
  // Read from the local cache when present (the Electron app passes its userData
  // path); otherwise pull the live Gist (CLI / launchd — there is no repo data/).
  const localAvailable = dataPath && existsSync(dataPath);
  const data = localAvailable
    ? JSON.parse(readFileSync(dataPath, 'utf-8'))
    : (await fetchGistFiles(['tournaments.json']))['tournaments.json'];
  const today = new Date().toISOString().slice(0, 10);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let updated = false;

  for (const tour of ['atp', 'wta']) {
    for (const tournament of data[tour]) {
      if (tournament.end >= today) continue;

      // Skip tournaments completed more than 30 days ago that already have a result
      const recentlyCompleted = tournament.end >= thirtyDaysAgo;
      if (tournament.winner && !recentlyCompleted) continue;

      const action = tournament.winner ? 'Re-verifying' : 'Fetching';
      console.log(`${action} result for: ${tournament.name} (${tournament.end})`);
      try {
        const result = tournament.level === 'team'
          ? await fetchTeamResult(tournament)
          : tournament.level === 'exhibition'
            ? await fetchExhibitionResult(tournament)
            : await fetchResultForTournament(tournament, tour);
        if (result) {
          const changed =
            tournament.winner !== result.winner ||
            tournament.runner_up !== result.runner_up ||
            tournament.score !== result.score;
          if (changed) {
            if (tournament.winner) {
              console.log(`  ↻ Corrected: was ${tournament.winner} def. ${tournament.runner_up} ${tournament.score}`);
            }
            tournament.winner = result.winner;
            tournament.runner_up = result.runner_up;
            tournament.score = result.score;
            // Team events also keep the nations' IOC codes (for flags).
            if (result.winner_code) {
              tournament.winner_code = result.winner_code;
              tournament.runner_up_code = result.runner_up_code;
            }
            updated = true;
          }
        }
      } catch (err) {
        console.error(`  Error fetching ${tournament.name}:`, err.message);
      }
    }
  }

  if (updated) {
    const content = JSON.stringify(data, null, 2) + '\n';
    if (localAvailable) writeFileSync(dataPath, content); // refresh the app's cache
    console.log('tournaments.json updated with new results.');
    await updateGistContent({ 'tournaments.json': content });
  } else {
    console.log('No missing results to update.');
  }

  return updated;
}

// Allow running directly: node scripts/fetchResults.js
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  fetchMissingResults().catch(console.error);
}
