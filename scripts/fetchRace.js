/**
 * Fetches the current season race standings (ATP Race to Turin / Race to the
 * WTA Finals) from the "Points breakdown" singles table on Wikipedia's
 * "<year> ATP Finals" / "<year> WTA Finals" pages, and stores the top 10 as
 * race.json in the Gist:
 *
 *   { atp: { season: 2026, asOf: "2026-09-14", players: [{ rank, name, country,
 *            points, tournaments, titles, qualified }] }, wta: { ... } }
 *
 * Unlike rankings.json this keeps only the latest snapshot — the race resets
 * every January, so history isn't useful. Runs daily after fetchRankings.
 * `season` is the year read (the current UTC year); the dialog hides standings
 * from any other season. `asOf` comes from the {{as of}} marker above the
 * table, which editors drop once the race is over — so it's null for a
 * finished season.
 *
 *   node scripts/fetchRace.js                    # fetch + push to Gist
 *   SKIP_GIST_PUSH=1 node scripts/fetchRace.js   # dry run, print only
 */

import { fileURLToPath } from 'url';
import path from 'path';
import { fetchGistFiles, updateGistContent } from './updateGist.js';

const UA = 'TennisCalendar/1.0 (https://github.com/abhinavp403/tennis-calendar; noreply@github.com)';
const TOP_N = 10;

async function getWikitext(title) {
  const url = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
    action: 'query', titles: title, prop: 'revisions', rvprop: 'content',
    rvslots: 'main', format: 'json', redirects: '1',
  });
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  const text = await res.text();
  if (text.trimStart().startsWith('<')) throw new Error('Wikipedia returned HTML (rate limited?)');
  const page = Object.values(JSON.parse(text).query?.pages ?? {})[0];
  return page?.revisions?.[0]?.slots?.main?.['*'] ?? '';
}

function abbreviateName(fullName) {
  const parts = fullName.trim().split(/\s+/);
  return parts.length < 2 ? fullName : `${parts[0][0]}. ${parts.slice(1).join(' ')}`;
}

// Strips a wikitable cell's leading marker and optional attribute block:
// `| bgcolor="yellow" | content` / `!colspan=4|Grand Slam` → content.
// Attributes never contain `[`, `{` or `<`, which keeps link pipes intact.
const cellContent = line => line.replace(/^[|!]\s*(?:[^|[{<]*\|(?!\|))?\s*/, '');

/**
 * The top header row groups the per-event columns, e.g. ATP:
 * `colspan="4" | Grand Slam`, `colspan="8" | ATP Masters 1000`,
 * `colspan="6" | Best other`. Returns one group key per result column
 * ('slam' | 'masters' | 'other'), or null if a group isn't recognised.
 */
function columnGroups(header) {
  const groups = [];
  for (const line of header.split('\n')) {
    const span = line.match(/^!.*?colspan="?(\d+)"?/);
    if (!span) continue;
    const label = cellContent(line);
    const key = /grand slam/i.test(label) ? 'slam'
      : /1000/.test(label) ? 'masters'
      : /other/i.test(label) ? 'other'
      : null;
    if (!key) return null;
    groups.push(...Array(parseInt(span[1], 10)).fill(key));
  }
  return groups.length ? groups : null;
}

/**
 * One per-event cell → { event, round, points } or null when empty (event
 * not played yet). Shapes seen:
 *   <!--Australian Open--> [[2026 Australian Open – Men's singles|SF]]<br/>800
 *   '''[[2026 Porsche Tennis Grand Prix – Singles|W]]'''<br/>500
 *   <!--US Open--> A<br/>0          (absent from a mandatory event)
 */
function parseResultCell(content) {
  // Column comments name the event ("Rome"), but some are just slot numbers.
  const comment = content.match(/<!--+\s*(.*?)\s*-*-->/)?.[1];
  const commentName = comment && !/^\d+$|only/i.test(comment) ? comment : null;
  const body = content.replace(/<!--.*?-->/g, '').trim();
  if (!body) return null;

  const link = body.match(/\[\[([^\]|]+)\|([^\]]+)\]\]/);
  const points = body.match(/<br\s*\/?>\s*'*([\d,]+)/)?.[1];
  const round = (link ? link[2] : body.split(/<br/i)[0]).replace(/'/g, '').trim();
  if (!round || points == null) return null;

  // "2026 Mutua Madrid Open – Men's singles" → "Mutua Madrid Open"
  const event = link
    ? link[1].replace(/^\d{4}\s+/, '').replace(/\s+–\s+.*$/, '').trim()
    : commentName;
  if (!event) return null;
  return { event, round, points: parseInt(points.replace(/,/g, ''), 10) };
}

/**
 * The singles race table is the first wikitable whose header has a "Total"
 * points column and a "Titles" column (the doubles table comes later).
 * Returns { asOf, players } or null.
 */
export function parseRace(wikitext) {
  const tables = wikitext.split(/\n\{\|/).slice(1);
  const tableIdx = tables.findIndex(t => /Total/.test(t.split('\n|-\n|')[0]) && /Titles/.test(t));
  if (tableIdx === -1) return null;
  const table = tables[tableIdx].split(/\n\|\}/)[0];

  // "''Updated {{as of|2026|9|14|lc=yes}}.''" sits just above the table.
  const before = wikitext.slice(0, wikitext.indexOf(tables[tableIdx]));
  const asOfs = [...before.matchAll(/\{\{as of\|(\d{4})\|(\d{1,2})\|(\d{1,2})/gi)];
  const last = asOfs.at(-1);
  const asOf = last
    ? `${last[1]}-${last[2].padStart(2, '0')}-${last[3].padStart(2, '0')}`
    : null;

  const [header, ...rows] = table.split(/\n\|-[^\n]*\n/);
  const groups = columnGroups(header);

  const players = [];
  let prevRank = null;
  for (const row of rows) {
    let lines = row.split('\n').map(l => l.trim()).filter(Boolean);
    // Tied players share one rank cell (`| rowspan=2 | 8`), so the second
    // tied row starts straight with the player cell — it inherits the rank.
    // Header rows (`! ...`) and the like never carry a player link here.
    const tieRow = /^\|/.test(lines[0] ?? '') && /\[\[/.test(lines[0]) && /flagicon/i.test(lines[0]);
    let rank, rankCell = '';
    if (tieRow) {
      if (prevRank == null) continue;
      rank = prevRank;
      lines = ['', ...lines];
    } else {
      // Rank cell: "|2", "| 3", "| bgcolor=gold | 1<sup>†</sup>",
      // "| 10{{efn|Players with more points … withdrew}}" — cellContent keeps
      // the number even when a footnote template follows it.
      rankCell = lines[0] ?? '';
      const rankMatch = cellContent(rankCell).match(/^(\d+)/);
      if (!rankMatch) continue;
      rank = parseInt(rankMatch[1], 10);
    }
    prevRank = rank;

    // Player cell: "{{flagicon|GER}} [[Alexander Zverev]]" or
    // "{{flagicon|}} [[2026 Aryna Sabalenka tennis season|Aryna Sabalenka]]"
    const playerLine = lines[1] ?? '';
    const link = playerLine.match(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/);
    if (!link) continue;
    const full = (link[2] || link[1]).replace(/\s*\([^)]*\)/g, '').trim();
    const country = playerLine.match(/\{\{flagicon\|([A-Z]{3})/)?.[1] ?? '';

    // Trailing header-style cells: "! 8,650" / "! 15" / "! 2" = total, tourn, titles
    const trailing = lines.filter(l => l.startsWith('!')).map(l => parseInt(l.replace(/[^\d]/g, ''), 10));
    if (trailing.length < 3 || trailing.some(Number.isNaN)) continue;
    const [points, tournaments, titles] = trailing.slice(-3);

    // Per-event cells sit between the player cell and the trailing totals.
    // Only trust them if the count matches the header's columns — otherwise
    // results would land under the wrong group. Totals are kept either way.
    const cells = lines.slice(2).filter(l => l.startsWith('|'));
    let results;
    if (groups && cells.length === groups.length) {
      results = cells
        .map((c, i) => {
          const r = parseResultCell(cellContent(c));
          return r && { ...r, group: groups[i] };
        })
        .filter(Boolean);
    }

    players.push({
      rank,
      name: abbreviateName(full),
      full,
      country,
      points,
      tournaments,
      titles,
      qualified: /†/.test(rankCell) || /†/.test(playerLine),
      ...(results && { results }),
    });
    if (players.length >= TOP_N) break;
  }
  return { asOf, players };
}

/**
 * A race table is complete when it starts at rank 1 and each rank equals its
 * position, except a tie, which repeats the previous rank on equal points.
 * A skipped row (the parser missing a format) shows up as a gap — counting
 * players alone would let "1–8, 10, 11" through.
 */
export function raceIsComplete(players) {
  if (players.length < TOP_N || players[0].rank !== 1) return false;
  return players.every((p, i) => i === 0 || p.rank === i + 1 ||
    (p.rank === players[i - 1].rank && p.points === players[i - 1].points));
}

export async function fetchRace(year = new Date().getUTCFullYear()) {
  const files = await fetchGistFiles(['players.json', 'rankings.json']);
  // race.json won't exist until the first successful run creates it.
  const existing = await fetchGistFiles(['race.json']).then(f => f['race.json']).catch(() => ({}));
  const playersJson = files['players.json'] ?? {};
  const rankings = files['rankings.json'] ?? {};

  const out = {};
  for (const [tour, page] of [['atp', `${year} ATP Finals`], ['wta', `${year} WTA Finals`]]) {
    console.log(`Fetching ${page}...`);
    const race = parseRace(await getWikitext(page));
    // Require a complete top 10: a partial parse (Wikipedia format change)
    // must not replace good data — but only data from this same season. In
    // early January the new page may not have a full table yet, and last
    // season's final standings must not show under the new season's Finals.
    if (!race || !raceIsComplete(race.players)) {
      const ranks = race?.players.map(p => p.rank).join(',') || 'none';
      if (existing[tour]?.season === year) {
        console.error(`  ✗ ${tour.toUpperCase()} race parse incomplete (ranks ${ranks}) — keeping previous`);
        out[tour] = existing[tour];
      } else {
        console.error(`  ✗ ${tour.toUpperCase()} race parse incomplete (ranks ${ranks}) — new season, storing empty ${year} race`);
        out[tour] = { season: year, asOf: null, players: [] };
      }
      continue;
    }

    // Country fallback for blank flags (e.g. neutral athletes): players.json,
    // then any rankings snapshot.
    const rankCountry = {};
    for (const snap of Object.values(rankings[tour] ?? {})) {
      for (const p of snap) if (p.country) rankCountry[p.name] = p.country;
    }
    for (const p of race.players) {
      if (!p.country) p.country = playersJson[tour]?.[p.name] ?? rankCountry[p.name] ?? '';
    }

    out[tour] = { season: year, ...race };
    console.log(`  ✓ ${tour.toUpperCase()} race as of ${race.asOf}:`);
    for (const p of race.players) {
      console.log(`    ${String(p.rank).padStart(2)}${p.qualified ? '†' : ' '} ${p.name.padEnd(22)} ${p.country.padEnd(4)} ${p.points}`);
    }
  }

  const content = JSON.stringify(out, null, 2) + '\n';
  if (content === JSON.stringify(existing, null, 2) + '\n') {
    console.log('race.json is up to date.');
    return false;
  }
  await updateGistContent({ 'race.json': content });
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  fetchRace().catch(err => { console.error(err); process.exit(1); });
}
