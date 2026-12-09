import dayjs from 'dayjs';

// One tournament across seasons ("series"). Ids are `{tour}-{slug}-{year}` and
// the slug carries over from year to year, so the id minus its year identifies
// the tournament: atp-brisbane-2026 and atp-brisbane-2027 → "atp-brisbane".
// Names can't be used — they change with sponsors.
//
// Exceptions: slugs that follow a host city which changes. Canada alternates
// Montreal and Toronto between the tours each year.
const SERIES_ALIASES = {
  'atp-montreal': 'atp-canadian-open',
  'atp-toronto': 'atp-canadian-open',
  'wta-montreal': 'wta-canadian-open',
  'wta-toronto': 'wta-canadian-open',
};

export function seriesKey(t) {
  const base = t.id.replace(/-\d{4}$/, '');
  return SERIES_ALIASES[base] ?? base;
}

/** Every edition of a series in one tour's list, newest first. */
export function editionsOf(tourTournaments, key) {
  return (tourTournaments ?? [])
    .filter(t => seriesKey(t) === key)
    .sort((a, b) => b.start.localeCompare(a.start));
}

/**
 * The edition a search result stands for: this season's, else the most recent
 * one that has started, else the next one (a tournament new next season).
 */
export function representativeEdition(editions, today = dayjs()) {
  const year = String(today.year());
  const todayStr = today.format('YYYY-MM-DD');
  return editions.find(t => t.start.startsWith(year))
    ?? [...editions].sort((a, b) => b.start.localeCompare(a.start)).find(t => t.start <= todayStr)
    ?? [...editions].sort((a, b) => a.start.localeCompare(b.start))[0];
}
