# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Stack

Electron + React 19 + Vite 8 + Tailwind CSS 4. ESM throughout (`"type": "module"`), except `electron/preload.cjs` which must remain CommonJS for Electron's security context. No test suite, no linter — validation is manual.

## Commands

```bash
npm run dev        # Vite + Electron concurrently (preferred for UI work)
npm run dev:vite   # Vite only at localhost:5173 (no Electron APIs available)
npm run build      # Vite build → dist/
npm run dist       # Vite build + electron-builder (creates .dmg / .exe / AppImage)
npm start          # Run Electron against an existing dist/ build
```

There are no test or lint commands. When changing data-pipeline scripts, run them directly: `node scripts/fetchResults.js`, `node scripts/fixDates.js`, `node scripts/fetchRankings.js`.

## Architecture: the data-flow is the load-bearing part

The non-obvious thing about this repo is that **the running app reads data from a GitHub Gist, not from the bundled JSON files**. Understand this before changing anything in `electron/main.js` or the `scripts/` folder.

### Two storage locations for the same JSON

There is **no `data/` directory** — the bundled `data/tournaments.json` / `data/rankings.json` were removed (commit `cf12e00`, "fetch exclusively from Gist"). The two live locations are:

1. **GitHub Gist** (`c75d3f961da94fdeed16cdbd8e2ec08e`) — the source of truth. The app fetches from `gist.githubusercontent.com/.../raw/{file}` on every launch; `dev:vite` fetches it too (see `src/dataSource.js`).
2. **`app.getPath('userData')`** — local cache the renderer reads from. Populated on each launch by `syncUserData()` in `electron/main.js`, with an 8-second timeout and silent fallback to the existing cached file if offline.

The data-maintenance scripts (`fetchResults.js`, `fetchRankings.js`, `fixDates.js`) **read from and write to the Gist**, via helpers in `scripts/updateGist.js` (`fetchGistFiles` reads authoritative content through the GitHub API; `updateGistContent` pushes). Auth is `gh auth token` (or `GH_TOKEN`/`GITHUB_TOKEN` in CI). Each script takes an optional local `dataPath`: when the file **exists** it reads/writes that (the Electron app passes its userData cache), otherwise it falls back to the Gist (CLI / launchd). The Gist push is what actually updates users; set `SKIP_GIST_PUSH=1` for a dry run.

### Background scripts run inside the Electron main process

`electron/main.js` imports and invokes `fixTournamentDates()`, `fetchMissingResults()`, and `fetchMissingRankings()` after `did-finish-load`, gated by a `last-run` timestamp file (`DATE_CHECK_INTERVAL_MS = 7 days`). Failures are swallowed. If you add a new background task, mirror this pattern — never block window creation on network I/O.

### Renderer ↔ main bridge

`electron/preload.cjs` is the only IPC surface. It exposes `getTournaments`, `getRankings`, `getPlayers`, `getRace`, `getProfiles`, `getSyncTime` (all `sendSync`), and `triggerSync` (async). The renderer never writes; it only reads via `window.electronAPI`. Adding new data access means: edit the preload, add a handler in `main.js`, then consume in React.

### Scheduled data updates

**`.github/workflows/daily-data-update.yml` is the live automation** — it runs `fixDates.js`, `fetchResults.js`, `enrichPlayers.js`, `fetchRankings.js`, `fetchRace.js`, then (weekly, see `profiles.json`) `fetchProfiles.js`, in that order, every 6 hours (01:23, 07:23, 13:23, 19:23 UTC), authenticating with the `GIST_TOKEN` secret. `fetchResults` only picks up a tournament once its end date has passed **in UTC**, so the 01:23 pass is what catches the previous day's finals; the others are catch-up passes. The odd minute is deliberate — GitHub deprioritises scheduled runs under load and the top of the hour is the busiest slot; on the old `0 1`/`0 9` schedule runs were being *created* 6–7 hours late (not queued — `created_at` equals `run_started_at`). Scheduled runs are best-effort, so treat the times as upper bounds, not guarantees.

Each script reads the current data and pushes its changes to the Gist — no git commit needed. Because they run sequentially and several touch `tournaments.json`, reads go through the GitHub API (read-your-writes) so each step sees the previous one's push.

`scripts/weeklyUpdate.sh` runs the same sequence and is kept for **manual local runs only**. It used to be wired to a launchd agent, which was removed — it had been failing with "Operation not permitted" because macOS TCC blocks launchd-spawned processes from reading `~/Documents`. Don't re-add a local scheduler; use the workflow.

## Data shapes

**`tournaments.json`**: `{atp: Tournament[], wta: Tournament[]}`. Each tournament has `id`, `name`, `level` (250 / 500 / 1000 / 1500 / 2000), `start`, `end` (ISO date strings), `location`, `surface`, `logo` (PNG in `public/logos/`), and optional `winner`, `runner_up`, `score` once completed. Names are abbreviated (`"C. Alcaraz"`); optional `winner_full` / `runner_up_full` carry the un-abbreviated form (`"Carlos Alcaraz"`). `buildPlayerStats` (`src/utils/playerStats.js`) uses them to power first-name player search; a player unresolved there simply stays last-name-searchable.

**Team events** — the Davis Cup Finals (in `atp`) and the Billie Jean King Cup Finals (in `wta`) — carry `level: "team"` and are won by nations, so `winner` / `runner_up` are country names ("Italy", "Czech Republic"), `score` is the tie score ("2–1"), and `winner_code` / `runner_up_code` hold IOC codes. They have no `logo` (the calendar shows an initials badge) and award no ranking points. **Anything built from players' results must skip them** — `isTeamEvent()` in `src/utils/levels.js`: `cumulativeCompleted` (so Player Stats, player search and the profiles' season record), the Champions wall, `enrichPlayers.js`, `fetchProfiles.js`, and `fixDates.js` (there's no singles final to date). They do appear in the calendar, tooltips, Month Results, tournament search and the `.ics` feed, in teal with a "Team" label (also in the legend). `fetchResults.js` reads their result with `parseFinalTie()` from the `=== Final ===` section of `"<year> Davis Cup Finals"` / `"<year> Billie Jean King Cup finals"` (lower-case "finals" — titles are case-sensitive after the first letter); team codes become names through `IOC_TO_ISO2` + `Intl.DisplayNames`, with tennis overrides (`CZE` → "Czech Republic", `GBR` → "Great Britain"). Each new season's two entries must be added by hand, like any tournament.

**`players.json`**: `{atp: { "A. Eala": "PHI" }, wta: {...}}` — abbreviated name → IOC country code, used for the flags in player stats, search, and the profile (`src/utils/flags.js` maps the code to a flag emoji). Rankings flags come from `rankings.json`'s own `country` field instead.

Both the full names and the countries are populated by **`scripts/enrichPlayers.js`**, which resolves each player from *their own Wikipedia article* (search `"<lastname> tennis player"`, match surname + initial) — independent of tournament-page scraping, so it isn't affected by tournament-name/page-title mismatches. The country comes from that article's `| country = {{PHI}}` infobox field, falling back to the season tour page's `{{flagicon|CAN}}` tag for articles using a format we don't parse. It runs daily after `fetchResults.js` and only looks up players missing a name or a country, so new finalists are picked up automatically.

**`race.json`**: `{atp: {season, asOf, players: RacePlayer[]}, wta: {...}}` — the current top 10 in the season race (ATP Race to Turin / Race to the WTA Finals), each with `rank`, `name`, `full`, `country`, `points`, `tournaments`, `titles`, `qualified`, and optional `results: [{event, round, points, group}]` — the per-event breakdown (`group` is `slam` / `masters` / `other`, from the table's top header colspans; `round: "A"` means skipped a mandatory event). `results` is only stored when a row's cell count matches the header's columns, so a layout change drops the breakdown rather than misfiling results; the per-event points always sum to `points`. Written by `scripts/fetchRace.js` from the singles "Points breakdown" table on Wikipedia's `"<year> ATP Finals"` / `"<year> WTA Finals"` pages (`<year>` = the current UTC year); only the latest snapshot is kept (the race resets each January). Each tour also stores `season`. A table is accepted only if it starts at rank 1 and advances by position, a repeated rank allowed only on equal points: tied players share one `rowspan` rank cell, so the second tied row has no rank of its own and inherits it, and a rank cell can carry a footnote (`| 10{{efn|…}}`) — both once made rows vanish silently. An incomplete parse keeps the previous data **only if it's from the same season**; otherwise it stores an empty race for the new year, so last season's final standings never sit under the new season's Finals in January (the new page often lacks a full table for a while). The dialog likewise hides standings whose `season` is *earlier* than the local year — not merely different: the script switches at midnight UTC, while it's still Dec 31 in the Americas, and the Finals shown follow the race's season then. The cutoff line and GAP column work by position, not rank, because tied players share a rank (two at #8 and no #9 is common early in a season). `asOf` comes from the `{{as of}}` marker above the table, which editors remove once the race is over, so a finished season has `asOf: null` and the dialog labels it "Final standings" (shown once the Finals' end date has passed). Shown in `RaceToFinalsDialog.jsx` with the qualification cutoff after #8. Optional in the renderer — if missing, the dialog shows an empty state.

**`profiles.json`**: `{atp: { "J. Sinner": {full, wikidata, dob, heightCm, plays, backhand, turnedPro, careerHigh, careerHighDate, careerTitles, birthplace, coach, checkedAt} }, wta: {...}}` — basic facts shown under the player's full name in `PlayerProfileDialog` (age is computed from `dob` at display time, never stored). Written by `scripts/fetchProfiles.js` from two sources: the player's **English Wikipedia infobox** for height, plays/backhand and turned pro (far better coverage than Wikidata — of 130 players, plays 129 vs 47, turned pro 108 vs 62 — and its heights cite the ATP/WTA sites), and **Wikidata (CC0)** for date of birth plus a fallback for any field the infobox lacks. Only individual facts are taken; no Wikipedia text and no photos (photos carry per-image copyright). The infobox parser handles `1.76 m`, `{{convert|1.91|m}}`, `{{convert|6|ft|4|in}}`, `{{height|ft=5|in=7}}`, citations, and both "Right-handed (…)" and the short "Right (…)" forms. Each player is reached via their Wikipedia article (trying `"<Full Name> (tennis)"` first — "Tommy Paul" is a disambiguation page) and accepted only if Wikidata lists the occupation "tennis player".

Also from the infobox: **career-high ranking** (with date), **career titles** — main tour only, so `"2 WTA, 5 ITF"` is 2 and `"2 WTA 125"` or `"12 ITF"` is 0 — **birthplace**, and **current coach**. Coach fields mix past and present; current = the undated names listed before the first dated one plus any open-ended stint (`(2026–present)`, `(since 2025)`, `(Dec 2024—)`), so Sinner is "Simone Vagnozzi & Magnus Norman"; failing that a lone recent start date (`(June 2026)`), then undated names anywhere. If every stint has ended, no coach is shown. At most two names.

A new player is searched for once. After that **every stored profile is re-read weekly** by its Wikidata id in batches of 50 (~6 requests for 130 players, no per-player search), because career titles, career high and coach change through the season. A fact that a refresh fails to read is kept from the previous version (`STICKY` in the script) — except coach, since "no current coach" is a real answer. A player not found at all is searched again after a week. `RECHECK_AFTER_DAYS` is 6, not 7, so consecutive Monday runs a few hours less than a week apart still refresh. `REBUILD_PROFILES=1` forces a re-read of everything.

**`rankings.json`**: `{atp: { [key]: Player[] }, wta: { [key]: Player[] }}`. Each player: `rank`, `name`, `country`, `points`, optional `movement`. Snapshot keys are **mixed**: legacy `"YYYY-MM"` (monthly, Jan–Jun 2026, treated as the month's last day) and `"YYYY-MM-DD"` (weekly, the exact Monday the rankings reflect, captured going forward). **Source: TennisExplorer** (`scripts/tennisExplorer.js`), with Wikipedia as a per-tour fallback. `https://www.tennisexplorer.com/ranking/{atp-men|wta-women}/` publishes both tours on the same schedule, states the Monday each table reflects (the `selected` option of its date dropdown), and offers earlier dates via `?date=YYYY-MM-DD` — so history is reachable, which Wikipedia never allowed. Its robots.txt disallows only `/redirect/`, `/terms-of-use/`, `/contact/`; requests need a browser User-Agent. `TE_BASE=https://invalid.test` forces the fallback for testing.

Two things the source doesn't give us directly. Names arrive as "Surname Firstname" with accents stripped and compound surnames unmarked ("Auger Aliassime Felix"), so `resolveName()` matches each against the canonical spellings already in `players.json` and stored snapshots — storing "F. Auger-Aliassime" and "I. Świątek", not what the page prints. Countries arrive as English names plus an ISO alpha-2 flag class, mapped back to IOC through `IOC_TO_ISO2` in `flags.js`, with any code we already hold for that player winning.

Wikipedia remains the fallback because it is hand-edited and drifts: `fetchRankings.js` reads the `{{As of|Y|M|D}}` marker from **each tour's own section** and gates and labels that tour independently (`MIN_SNAPSHOT_GAP_DAYS=3 node scripts/fetchRankings.js` overrides the ≥6-day gap for a one-off capture). The two sections are edited separately and routinely disagree — on 14 Oct 2026 ATP read "as of 5 October" while WTA was at 12 October — so a single shared date would both gate on the laggard and file the fresher tour's table under the wrong Monday.

Before storing, a table must have ≥10 players, start at rank 1, and advance by position, with a repeated rank allowed only when the points match (a genuine tie). The count alone wasn't enough: on 19 Oct 2026 Wikipedia put a blank line between the ATP rank-1 cell and Sinner's row, the parser skipped him, and 19 players starting at rank 2 were stored silently. Players the page tags `{{noflag}}` (neutral athletes) get their country from `players.json` first, then from any stored snapshot.

Consumers normalize both key forms via a `keyDate`/`rankingKeyDate` helper (see `Calendar.jsx` and `RankingsDialog.jsx`). Two stored snapshots predate the completeness guard and are wrong: `wta 2026-05` is missing rank 12 and `wta 2026-09-14` has two players at rank 19 on different points. These were unfixable while Wikipedia was the source (it exposes only the current week), but TennisExplorer serves dated history, so `fetchRankingTable(tour, { date })` can now re-fetch and repair them. `Calendar.jsx` falls back to the latest snapshot for the month **in progress** (labelled "Latest"), since the first fortnight of a month often has none of its own.

## UI conventions

- Single-page React (no router). State lives in `App.jsx`: `tour` ('atp' | 'wta'), `currentDate` (dayjs object). No context, no Redux.
- Most theming is via inline `style` props rather than Tailwind classes, because colors are computed from tour and tournament level dynamically. Don't refactor these to utility classes blindly.
- Tier colors: Grand Slam / 1500 = violet, 1000 = amber, 500 = blue, 250 = grey. Tour accents: ATP = blue gradient, WTA = pink gradient.

## ICS calendar export

`scripts/export_ics.py` (Python 3) generates `tennis_calendar.ics` **from the Gist** (falling back to a local `data/tournaments.json` only if the fetch fails) — one all-day event per tournament on its final day, titled `[Tour - Level] Name`. The `.gitattributes` rule `*.ics text eol=crlf` preserves CRLF line endings (required by RFC 5545).

`.github/workflows/update-ics.yml` regenerates and commits the .ics, then serves it from the repo over `raw.githubusercontent.com` for URL subscriptions. It runs **once a day at 13:53 UTC, January–November** (`53 13 * 1-11 *`), and not at all in December, when the season is over; it resumes on its own on 1 January. 13:53 falls after the 01:23 data pass that catches the previous day's finals and the 07:23 catch-up pass, with hours of margin for GitHub's late starts, and 30 minutes after the 13:23 pass. It ran four times a day until November 2026, but real changes come about twice a week (after weekend finals), so the extra checks bought nothing. It previously triggered on pushes to `data/tournaments.json`; that file was removed in `cf12e00`, so the workflow silently stopped firing and the feed sat frozen from May to August 2026. A `workflow_run` chain off "Daily Data Update" would express the dependency better but never fired in testing, so the schedule is deliberate — keep it after the data workflow's morning passes if you change either's times.

Every run re-stamps `DTSTAMP` on every event, so the commit step diffs with `DTSTAMP:` lines stripped — otherwise it would commit twice a day with no real change.

## Distribution

`.github/workflows/build.yml` is `workflow_dispatch` only. Builds .dmg (macOS) and .exe (Windows) via electron-builder; the resulting artifacts are unsigned. Linux AppImage is configured in `package.json` but no CI job builds it.

## Gotchas

- **`dev:vite` shows real data** — in web mode `src/dataSource.js` fetches the Gist directly (no `window.electronAPI` needed). `npm run dev` (Electron) is only required when exercising the IPC bridge or the in-app background update tasks.
- **`end` is that tour's *singles* final day** — which is why `fixDates.js` reads only the per-tour singles subpage (`"<year> <Event> – Women's singles"` / `"– Men's singles"` / `"– Singles"`) and never the parent article's date range. The parent range ends on the **doubles** final (2026 Berlin reads "15–22 June"; singles was the 21st) and, on a **combined ATP/WTA** page, on the **men's** final (2026 Miami: WTA Mar 28, ATP Mar 29) — so using it pushes dates a day late. Roughly 86% of subpages carry no infobox date, so most tournaments can't be auto-verified; the script logs "No singles final date … leaving X alone" and makes no change. That's deliberate: it runs unattended twice a day, so a wrong correction is worse than none. Fix those by hand in the Gist (as was done for Adelaide, Eastbourne ATP, Iași and the SP Open).
- **Wikipedia scrapers are fragile** — both `fixDates.js` and `fetchResults.js` have a hand-maintained `WIKI_NAME_MAP` for tournaments whose Wikipedia page name differs from the display name. When a scraper resolves the wrong page, results/full-names silently don't get captured for that tournament (guarded against writing *wrong* data, but it means a gap). When adding tournaments, check whether they need a mapping.
- **All seasons live in one `tournaments.json`** — a new season's entries are appended to the same `atp` / `wta` arrays with `-YYYY` ids (`atp-brisbane-2027`); past seasons are kept. Anything season-shaped filters by year rather than assuming one: Player Stats (`cumulativeCompleted`), the Champions Wall (the viewed month's year), the Back button (earliest season in the data), the month picker, tournament search (one row per tournament showing its current edition, with a 🗓️ button for `TournamentHistoryDialog`'s year-over-year results; editions are grouped by id minus year in `src/utils/series.js`, which also aliases slugs that follow a changing host city — Canada's Montreal/Toronto — so keep a tournament's slug stable across seasons or add an alias there), and `enrichPlayers.js` (this and last season's tour pages). Each new season's calendar is added by hand: weeks fall one day earlier each year, so most dates are the previous year's +364 days.
- **Vite `base: './'`** is required so `file://` URLs work in the packaged Electron app. Don't change this.
- **Preload must stay `.cjs`** — Electron's `contextBridge` won't load it as ESM in the security context.
