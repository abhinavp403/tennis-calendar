// Tournament level → display label and tier colour, shared by every place that
// tags a tournament with its level (calendar, results, search, player profile,
// Player Stats tooltip). Colours match the calendar legend: Grand Slam / Finals
// violet, 1000 amber, 500 blue, 250 grey, team events teal, exhibitions rose.
//
// Team events (Davis Cup / Billie Jean King Cup Finals) carry level "team":
// they award no ranking points and are won by a nation, so their winner and
// runner_up are countries, not players. Anything built from players' results —
// Player Stats, player search, profiles, the Champions wall — must skip them
// (see isTeamEvent).
//
// Exhibitions (the Six Kings Slam) carry level "exhibition": not tour events,
// no ranking points, results don't count in head-to-heads. Their result is
// shown on the calendar like any other, but they're kept out of the same
// player-built views as team events (see isPlayerEvent).

export const isTeamEvent = t => t?.level === 'team';
export const isExhibition = t => t?.level === 'exhibition';
/** A tour event won by a player — the only kind that feeds player stats. */
export const isPlayerEvent = t => !isTeamEvent(t) && !isExhibition(t);

export const levelLabel = level => {
  if (level === 'team') return 'Team';
  if (level === 'exhibition') return 'Exhibition';
  if (level === 2000) return 'Grand Slam';
  if (level === 1500) return 'Finals';
  if (level === 1000 || level === 500 || level === 250) return String(level);
  return level != null ? String(level) : '';
};

const LEVEL_COLOR = {
  2000: '#a78bfa', 1500: '#a78bfa', 1000: '#f59e0b', 500: '#3b82f6', 250: '#8b8fa8',
  team: '#14b8a6', exhibition: '#f43f5e',
};

export const levelColor = level => LEVEL_COLOR[level] ?? '#8b8fa8';
