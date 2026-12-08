/**
 * Build-time data access.
 *
 * Every function here runs during `next build` (Server Components only) and
 * reads the committed JSON in `data/`. Nothing in this module reaches the
 * browser, so reading from disk with `node:fs` is safe and avoids bundling the
 * whole dataset into the client payload.
 *
 * Live in-progress data is fetched in `getLiveSeason()`, also at build time —
 * the site is redeployed on a schedule, so "live" means "as of the last build".
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { withBasePath } from "./base-path.ts";
import {
  candidateProviders,
  refsBySeason,
  type LeagueRef,
  type Provider,
} from "./league-ref.ts";
import { espnProvider } from "./live/espn.ts";
import { sleeperProvider } from "./live/sleeper.ts";
import type { LiveProvider } from "./live/types.ts";
import { meetingId } from "./meeting.ts";
import type { DerivedLow, SeasonLows, TeamMap } from "./punishments.ts";
import type { SheetSource } from "./sheets-read.ts";
import { MARK_DEPTH, type RecordList, type RecordThresholds } from "./record-marks.ts";
import {
  resolveSeasonPunishment,
  type SeasonPunishment,
  type SeasonPunishmentEntry,
} from "./season-punishment.ts";

import type {
  BracketMatch,
  DraftPickRecord,
  KeeperContract,
  LeagueRecords,
  Matchup,
  Owner,
  OwnerRecord,
  PlayerMeta,
  PlayerTransaction,
  PlayerUsage,
  SeasonKeepers,
  Trade,
  TradeReturn,
  TradeSeason,
  TradeSide,
  TradeStat,
  LiveSeason,
  SeasonSummary,
  WeeklyLow,
} from "./types.ts";

/**
 * The league this build serves.
 *
 * One build per league (see next.config.ts), so a single slug is correct for the
 * whole process — there is no request-scoped league to thread through. Adding a
 * league adds a build, not a code path.
 */
export const LEAGUE = process.env.LEAGUE ?? "den-ops";
const DATA = join(process.cwd(), "data", LEAGUE);
const SHARED_DATA = join(process.cwd(), "data");
const CONFIG = join(process.cwd(), "config", "leagues", LEAGUE);

/**
 * Reads a derived JSON file, ONCE per process.
 *
 * Without the cache every accessor re-read and re-parsed its file on every call,
 * and these are called per page across a static export of ~1200 pages. The data
 * cannot change mid-build — the whole point of committing it — so a plain module
 * map is safe. Each of Next's workers keeps its own copy, which is fine.
 */
const fileCache = new Map<string, unknown>();

function load<T>(relPath: string, fallback: T): T {
  if (fileCache.has(relPath)) return fileCache.get(relPath) as T;
  const p = join(DATA, relPath);
  const value = existsSync(p)
    ? (JSON.parse(readFileSync(p, "utf8")) as T)
    : fallback;
  fileCache.set(relPath, value);
  return value;
}

/** Memoises a zero-argument accessor. Same reasoning as `load`. */
function once<T>(fn: () => T): () => T {
  let cached: { v: T } | null = null;
  return () => (cached ??= { v: fn() }).v;
}

export const getOwners = (): Owner[] => load("derived/owners.json", []);
export const getSeasons = (): SeasonSummary[] =>
  load("derived/seasons.json", []);
export const getMatchupHistory = (): Matchup[] =>
  load("derived/matchups.json", []);
export const getOwnerRecords = (): OwnerRecord[] =>
  load("derived/owner-records.json", []);
/**
 * Slim player index, minus anyone the overrides ignore.
 *
 * Placeholder players drafted as keeper stand-ins are filtered here rather than
 * at sync time: `data/raw` stays a faithful record of what Sleeper actually
 * returned, and the correction lives in one declarative place.
 */
/**
 * What team a player was on at a given point, most specific answer first.
 *
 * `players.json` holds the CURRENT team, which is what a keeper board or a
 * profile wants — they are about the player now. A matchup page is a record of a
 * game that happened, so it wants the team at the time: Carson Wentz was PHI in
 * 2019, not MIN.
 *
 * THREE LAYERS, narrowing:
 *
 * `weekly` is exact, and only `sync` can write it — Sleeper reports a player's
 * current team and nothing else, so team-at-the-time exists only if it is
 * captured as the week finalizes. It holds the differences alone, so it is empty
 * in a week nobody was traded, which is most weeks.
 *
 * `seasons` is the baseline recovered from ESPN by `import:player-teams`, one
 * team per player per year. It cannot see a midseason trade.
 *
 * Then the player's current team, which is what every page showed before any of
 * this existed and is still right for a recent game.
 *
 * Shared across leagues, like `players.json` — which team someone played for is
 * a fact about the NFL.
 */
interface PlayerTeamFile {
  seasons: Record<string, Record<string, string>>;
  weekly: Record<string, Record<string, Record<string, string>>>;
  /** `season -> team -> bye week`. */
  byes: Record<string, Record<string, number>>;
}

const playerTeamFile = once((): PlayerTeamFile => {
  const p = join(SHARED_DATA, "player-teams.json");
  return existsSync(p)
    ? (JSON.parse(readFileSync(p, "utf8")) as PlayerTeamFile)
    : { seasons: {}, weekly: {}, byes: {} };
});

/** Team by player for one week, ready to hand to a lineup. */
export function getPlayerTeamsAt(
  season: number,
  week: number,
): Record<string, string> {
  const f = playerTeamFile();
  return {
    ...(f.seasons[String(season)] ?? {}),
    ...(f.weekly[String(season)]?.[String(week)] ?? {}),
  };
}

export const getPlayers = (): Record<string, PlayerMeta> => {
  const all = JSON.parse(
    readFileSync(join(SHARED_DATA, "players.json"), "utf8"),
  ) as Record<string, PlayerMeta>;
  // `data/players.json` is the union across leagues, so it must be narrowed to
  // the players THIS league references — otherwise every league would generate a
  // player page for the others' players, with no data on it.
  const mine = load<string[] | null>("raw/player-ids.json", null);
  const scoped = mine
    ? Object.fromEntries(
        mine.filter((id) => all[id]).map((id) => [id, all[id]]),
      )
    : all;
  // Optional: only a keeper league needs corrections, and a league with nothing
  // to correct should not have to carry an empty file.
  const overridesPath = join(CONFIG, "keeper-overrides.json");
  const ignored = new Set(
    existsSync(overridesPath)
      ? ((
          JSON.parse(readFileSync(overridesPath, "utf8")) as {
            ignorePlayerIds?: string[];
          }
        ).ignorePlayerIds ?? [])
      : [],
  );
  if (!ignored.size) return scoped;
  return Object.fromEntries(
    Object.entries(scoped).filter(([id]) => !ignored.has(id)),
  );
};
/**
 * ESPN's written season outlook per player, keyed by Sleeper id.
 *
 * SHARED ACROSS LEAGUES like `players.json` — what ESPN thinks of a player is a
 * fact about the NFL. Optional: written by `npm run import:espn:outlooks`, which
 * is run by hand once a year, so a checkout that has never run it simply has no
 * outlooks rather than a broken build.
 *
 * `capturedAt` matters more than it looks. Outlooks are written in the preseason
 * and never revised, so by November one is describing a season that has already
 * happened. Anything rendering them should say when they were written.
 */
export const getOutlooks = once(
  (): { season: number | null; capturedAt: string | null; outlooks: Record<string, string> } => {
    const p = join(SHARED_DATA, "espn-outlooks.json");
    if (!existsSync(p)) return { season: null, capturedAt: null, outlooks: {} };
    return JSON.parse(readFileSync(p, "utf8")) as {
      season: number;
      capturedAt: string;
      outlooks: Record<string, string>;
    };
  },
);

export interface Projection {
  /** Sleeper's draft-board RK — its own ordering, not one derived here. */
  rank: number | null;
  /** Sleeper's PPR ADP, the figure `rank` orders by. */
  adp_ppr: number | null;
  gp?: number | null;
  pts_ppr?: number | null;
  pts_half_ppr?: number | null;
  pts_std?: number | null;
  rec?: number | null;
  rec_yd?: number | null;
  rec_td?: number | null;
  rush_att?: number | null;
  rush_yd?: number | null;
  rush_td?: number | null;
  pass_yd?: number | null;
  pass_td?: number | null;
  pass_int?: number | null;
}

/**
 * Sleeper's season projections, keyed by Sleeper id.
 *
 * SHARED like `players.json` and written by `npm run import:sleeper:projections`.
 * Optional — an undocumented endpoint feeds it, so a checkout that has never run
 * the importer, or a week when Sleeper drops the route, gets an empty map rather
 * than a failed build.
 *
 * A SEASON TOTAL IS NOT A DEN OPS TOTAL. `gp` is 18: these project the full NFL
 * season, while this league scores a 14-week regular season. Per-game is the
 * comparable number and is what the UI should lead with.
 */
export const getProjections = once(
  (): { season: number | null; capturedAt: string | null; players: Record<string, Projection> } => {
    const p = join(SHARED_DATA, "projections.json");
    if (!existsSync(p)) return { season: null, capturedAt: null, players: {} };
    return JSON.parse(readFileSync(p, "utf8")) as {
      season: number;
      capturedAt: string;
      players: Record<string, Projection>;
    };
  },
);

/**
 * Which seasons have week-by-week scores, as a phrase for UI copy.
 *
 * Derived, never hardcoded. Coverage used to be "2024 onward"; recovering the
 * 2019 ESPN scoreboards made that wrong everywhere it was written down. Anything
 * that describes coverage should read it from here so the next recovered season
 * updates the copy for free.
 */
export const weeklyCoverage = once(
  (): {
    seasons: number[];
    /** e.g. "2019 and 2024-2025", or "no seasons". */
    label: string;
    /** Seasons on record with postseason scores only. */
    missing: number[];
    missingLabel: string;
  } => {
    const withWeekly = new Set(getMatchupHistory().map((m) => m.season));
    const all = getSeasons().map((s) => s.season);
    const seasons = all.filter((y) => withWeekly.has(y)).sort((a, b) => a - b);
    const missing = all.filter((y) => !withWeekly.has(y)).sort((a, b) => a - b);
    return {
      seasons,
      label: rangeLabel(seasons),
      missing,
      missingLabel: rangeLabel(missing),
    };
  },
);

/** [2019,2024,2025] -> "2019 and 2024-2025". Collapses runs so copy stays short. */
function rangeLabel(years: number[]): string {
  if (!years.length) return "no seasons";
  const runs: string[] = [];
  let start = years[0];
  let prev = years[0];
  for (const y of years.slice(1)) {
    if (y === prev + 1) {
      prev = y;
      continue;
    }
    runs.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = prev = y;
  }
  runs.push(start === prev ? `${start}` : `${start}-${prev}`);
  return runs.length === 1
    ? runs[0]
    : `${runs.slice(0, -1).join(", ")} and ${runs[runs.length - 1]}`;
}

export const getWeeklyLows = (): WeeklyLow[] =>
  load("derived/weekly-lows.json", []);

/**
 * The starting lineup shape for a season — "QB, RB, RB, WR, ...".
 *
 * NOT READ OFF THE SEASON SUMMARY, because the season being played has none:
 * derive emits summaries only for finished seasons. The shape is settled before
 * kickoff though, so it travels separately and a matchup page can label its
 * Slot column in week one instead of printing FLEX down the whole list.
 */
export const getRosterPositions = (season: number): string[] =>
  load<Record<string, string[]>>("derived/roster-positions.json", {})[String(season)] ?? [];

/**
 * Lookup for "was this team the low scorer that week", keyed `season:week:slug`.
 *
 * Returns an EMPTY set unless the league attaches a punishment to it, so callers
 * do not each have to remember the flag — a league without the rule simply has no
 * low scorers to mark.
 */
export const getWeeklyLowKeys = once((): Set<string> => {
  if (!features().weeklyLowPunishment) return new Set();
  return new Set(
    getWeeklyLows().map((w) => `${w.season}:${w.week}:${w.ownerSlug}`),
  );
});

/**
 * The weekly lows the punishment tracker renders, with the game attached.
 *
 * The tracker runs in the browser off a Google Sheet, but WHO LOST is derived
 * here from Sleeper's scores and handed to it — the sheet's own loser column is
 * only a fallback for a week that has not been archived yet. Shipping the score
 * and a resolved matchup id alongside is what lets the ledger link a punishment
 * to the game that earned it.
 *
 * `matchupPageId` rather than a constructed id: a multi-week matchup has one
 * page, keyed by its first week. Regular-season weeks are single today, but
 * building the id by hand is exactly what produced four dead links on the record
 * book.
 */
export const getPunishmentLows = once((): SeasonLows[] => {
  if (!features().weeklyLowPunishment) return [];

  const opponent = new Map<string, string>();
  for (const m of getMatchupHistory()) {
    opponent.set(`${m.season}:${m.week}:${m.home.ownerSlug}`, m.away.ownerSlug);
    opponent.set(`${m.season}:${m.week}:${m.away.ownerSlug}`, m.home.ownerSlug);
  }
  const weeks = new Map(
    getSeasons().map((s) => [s.season, s.regularSeasonWeeks]),
  );

  const bySeason = new Map<number, SeasonLows>();
  /**
   * SEEDED WITH EVERY SEASON THE LEAGUE HAS EXISTED FOR, before the lows are
   * added, so the current one is present with no weeks yet.
   *
   * The tracker's season switcher and its loading skeleton both read this list,
   * and both are drawn before the sheet answers. Derived from weekly lows alone
   * it would omit the season being played — the page would open on last year,
   * draw a full ledger skeleton for it, and then rearrange into this year's
   * ballot the moment the feed landed, which is the exact jump a skeleton exists
   * to avoid.
   */
  for (const year of Object.keys(getConfig().knownLeagueIds ?? {})) {
    const season = Number(year);
    if (!Number.isFinite(season)) continue;
    bySeason.set(season, {
      season,
      regularSeasonWeeks: weeks.get(season) ?? 0,
      lows: [],
    });
  }
  for (const w of getWeeklyLows()) {
    const entry = bySeason.get(w.season) ?? {
      season: w.season,
      regularSeasonWeeks: weeks.get(w.season) ?? 0,
      lows: [] as DerivedLow[],
    };
    entry.lows.push({
      season: w.season,
      week: w.week,
      ownerSlug: w.ownerSlug,
      points: w.points,
      matchupId: matchupPageId(
        w.season,
        w.week,
        w.ownerSlug,
        opponent.get(`${w.season}:${w.week}:${w.ownerSlug}`),
      ),
    });
    bySeason.set(w.season, entry);
  }
  return [...bySeason.values()].sort((a, b) => b.season - a.season);
});

/**
 * Everyone credited with each team-season, for the punishment tracker.
 *
 * A weekly low is keyed to the PRIMARY owner, so a co-owned team would otherwise
 * be reported as one of its two people — naming Robbie for a week Robbie and
 * Thomas lost together. This resolves the primary slug back to the whole team.
 *
 * MIRRORS `creditedNames`, which does the same job for a headline: full name
 * when someone plays alone, first names when a team is shared, because two full
 * names do not fit a table cell. It cannot be reused directly — that returns one
 * joined string, and each person here needs their own link and `data-owner`.
 */
export const getPunishmentTeams = once((): TeamMap => {
  // Both punishment features name a co-owned team in full, so the gate is the
  // union rather than the weekly flag alone — a league with only the yearly
  // punishment would otherwise get an empty map and name half a team.
  const f = features();
  if (!f.weeklyLowPunishment && !f.seasonPunishment) return {};
  const owners = getOwnerMap();
  const out: TeamMap = {};
  for (const s of getSeasons()) {
    for (const r of s.standings) {
      const slugs = r.ownerSlugs?.length ? r.ownerSlugs : [r.ownerSlug];
      out[`${s.season}:${r.ownerSlug}`] = slugs.map((slug) => ({
        slug,
        label:
          (slugs.length === 1
            ? owners.get(slug)?.name
            : owners.get(slug)?.firstName) ?? slug,
        first: owners.get(slug)?.firstName ?? slug,
      }));
    }
  }
  return out;
});

/**
 * The last-place punishment for every season that had one.
 *
 * READ FROM CONFIG, JOINED TO DERIVED DATA. The text and the completion date are
 * hand-written and committed; who owes it is never written down, because
 * `SeasonSummary.lastPlace` already knows — see lib/season-punishment.
 *
 * OPTIONAL FILE, like `keeper-overrides.json`: a league that does not play this
 * game should not have to carry an empty one, and a season with no entry is a
 * season that had no punishment rather than a gap in the data.
 */
export const getSeasonPunishments = once((): Map<number, SeasonPunishment> => {
  const out = new Map<number, SeasonPunishment>();
  if (!features().seasonPunishment) return out;

  const path = join(CONFIG, "season-punishments.json");
  const entries = existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as Record<
        string,
        SeasonPunishmentEntry
      >)
    : {};

  /**
   * EVERY SEASON THE CONFIG NAMES, not only the finished ones.
   *
   * This used to walk `getSeasons()`, which holds finalized seasons alone —
   * derive writes no summary for one still being played. A punishment decided
   * for the CURRENT season was therefore read, resolved and thrown away, and
   * nothing appeared anywhere until January. That is backwards: the panel has
   * a `pending` state for exactly this, "decided, and nobody knows yet who
   * owes it", and the season in play is when people most want to see it.
   *
   * Last place is looked up where it exists and passed as null where it does
   * not, which is what puts the entry in that pending state.
   */
  const lastPlaceBy = new Map(getSeasons().map((s) => [s.season, s.lastPlace]));
  const years = new Set<number>([
    ...lastPlaceBy.keys(),
    ...Object.keys(entries)
      .map(Number)
      .filter((n) => Number.isFinite(n)),
  ]);
  for (const season of [...years].sort((a, b) => a - b)) {
    const resolved = resolveSeasonPunishment(
      season,
      entries[String(season)],
      lastPlaceBy.get(season) ?? null,
    );
    if (resolved) out.set(season, resolved);
  }
  return out;
});

/** One season's, or null when that season had none. */
export const getSeasonPunishment = (season: number): SeasonPunishment | null =>
  getSeasonPunishments().get(season) ?? null;

export const getDrafts = (): DraftPickRecord[] =>
  load("derived/drafts.json", []);

/**
 * Per player, what each owner got out of them each season.
 *
 * ONE PASS FOR THE WHOLE BUILD. A player page that scanned every matchup itself
 * would be O(pages x matchups) — 650 pages against 800 games — which is exactly
 * the shape that made the build four minutes before the accessors were memoised.
 *
 * Summed rather than derived at import: `playerPoints` already carries the whole
 * roster and `starters` the subset that counted, for both providers, so there is
 * nothing to reconcile and no new file to keep in step.
 */
/**
 * True when this player's NFL team was idle that week.
 *
 * Shared by every per-game figure on the site, so a bye is discounted the same
 * way wherever it appears.
 */
const byeFilter = once(() => {
  const teams = playerTeamFile();
  /**
   * A BYE IS NOT A GAME HE PLAYED BADLY. His NFL team was idle, so a zero there
   * says nothing about the player or about the owner who started him, and
   * counting it drags every average down by the schedule. Left out of the counts
   * entirely rather than shown as a zero.
   *
   * Needs both his team that season and that team's bye, so the 2% of players
   * with no team on file still count their bye — better than dropping a real
   * week for someone we cannot place.
   */
  return (
    season: number,
    week: number,
    playerId: string,
    points: number,
  ): boolean => {
    // A BYE SCORES ZERO, ALWAYS. So a non-zero week is proof this is not one, and
    // the team on file must be wrong for that week — which happens, because the
    // team is recorded per SEASON and players are traded mid-season. Hockenson
    // went DET to MIN in 2022; without this guard his real week 7 for Detroit was
    // discarded as Minnesota's bye, quietly deleting 8.8 points he scored.
    if (points !== 0) return false;
    // Weekly first: from 2026 `sync` records the exact team as each week
    // finalizes, which is the only way a midseason trade gets the right bye.
    const team =
      teams.weekly[String(season)]?.[String(week)]?.[playerId] ??
      teams.seasons[String(season)]?.[playerId];
    return team ? teams.byes[String(season)]?.[team] === week : false;
  };
});

/**
 * Whether a player's NFL team was idle that week, for callers outside this file.
 *
 * Exported so the trade tree discounts a bye the same way every other per-game
 * figure does. Duplicating the rule would be the only alternative, and two copies
 * of "a bye is not a game he played badly" is exactly how they drift.
 */
export const onBye = (
  season: number,
  week: number,
  playerId: string,
  points: number,
): boolean => byeFilter()(season, week, playerId, points);

export const getPlayerUsage = once((): Record<string, PlayerUsage[]> => {
  const onBye = byeFilter();
  const acc = new Map<string, PlayerUsage>();
  for (const m of getMatchupHistory()) {
    for (const side of [m.home, m.away]) {
      const started = new Set(side.starters);
      for (const [playerId, points] of Object.entries(side.playerPoints)) {
        if (onBye(m.season, m.week, playerId, points)) continue;
        const key = `${playerId}|${m.season}|${side.ownerSlug}`;
        const row = acc.get(key) ?? {
          season: m.season,
          ownerSlug: side.ownerSlug,
          rostered: 0,
          started: 0,
          startPoints: 0,
          benchPoints: 0,
          lastWeek: 0,
        };
        row.rostered += 1;
        row.lastWeek = Math.max(row.lastWeek, m.week);
        if (started.has(playerId)) {
          row.started += 1;
          row.startPoints += points;
        } else {
          row.benchPoints += points;
        }
        acc.set(key, row);
      }
    }
  }

  const out: Record<string, PlayerUsage[]> = {};
  for (const [key, row] of acc) {
    const playerId = key.slice(0, key.indexOf("|"));
    row.startPoints = Number(row.startPoints.toFixed(2));
    row.benchPoints = Number(row.benchPoints.toFixed(2));
    (out[playerId] ??= []).push(row);
  }
  // Newest first, matching the transaction timeline beside it — and WITHIN a
  // season by who had him last, so the order tracks the moves that produced it
  // rather than the alphabet.
  for (const rows of Object.values(out)) {
    rows.sort((a, b) => b.season - a.season || b.lastWeek - a.lastWeek);
  }
  return out;
});
/**
 * What each side of a trade got out of it, for the rest of that season.
 *
 * The nearest thing to "who won", and deliberately not a verdict: it counts what
 * the players actually returned, and says nothing about picks, which pay off in a
 * different season, or about a team that needed a position rather than points.
 *
 * BROKEN OUT PER PLAYER as well as totalled: a two-for-two where one player
 * carried the whole return is a different deal from one where both contributed,
 * and a total alone hides that.
 *
 * COUNTED WHILE GENUINELY ROSTERED, from the trade week on. Matching on the owner
 * rather than just the week handles both awkward cases for free: a player flipped
 * on again stops counting for the middle team, and a trade processed before that
 * week's games still picks the week up.
 *
 * Vetoed trades are included — they are in the lists, and their return is
 * correctly nothing, since nobody ever rostered anyone.
 */
export const getTradeReturns = once((): Record<string, TradeReturn> => {
  const onBye = byeFilter();
  const byWeek = new Map<string, Map<string, Matchup["home"]>>();
  for (const m of getMatchupHistory()) {
    const key = `${m.season}|${m.week}`;
    const at = byWeek.get(key) ?? new Map<string, Matchup["home"]>();
    for (const side of [m.home, m.away]) at.set(side.ownerSlug, side);
    byWeek.set(key, at);
  }

  // Keeper picks by season and owner, so the chain below is a lookup rather than
  // a scan of 1,300 draft picks per trade.
  const keptBy = new Map<string, Map<string, number>>();
  for (const p of getDrafts()) {
    if (!p.isKeeper || !p.ownerSlug) continue;
    const key = `${p.season}|${p.ownerSlug}`;
    const m = keptBy.get(key) ?? new Map<string, number>();
    m.set(p.playerId, p.round);
    keptBy.set(key, m);
  }

  const history = getPlayerHistory();
  const blank = (): TradeStat => ({
    games: 0,
    started: 0,
    startPoints: 0,
    benchPoints: 0,
  });

  const sum = (a: TradeStat, b: TradeStat): TradeStat => ({
    games: a.games + b.games,
    started: a.started + b.started,
    startPoints: Number((a.startPoints + b.startPoints).toFixed(2)),
    benchPoints: Number((a.benchPoints + b.benchPoints).toFixed(2)),
  });

  /** One owner's totals for a set of players over one season, from `fromWeek`. */
  const tally = (
    season: number,
    owner: string,
    ids: string[],
    fromWeek: number,
  ): { byPlayer: Record<string, TradeStat>; total: TradeStat } => {
    const byPlayer: Record<string, TradeStat> = Object.fromEntries(
      ids.map((id) => [id, blank()]),
    );
    for (let week = fromWeek; week <= 25; week++) {
      const side = byWeek.get(`${season}|${week}`)?.get(owner);
      if (!side) continue;
      const started = new Set(side.starters);
      for (const playerId of ids) {
        const points = side.playerPoints[playerId];
        if (points === undefined) continue;
        if (onBye(season, week, playerId, points)) continue;
        const one = byPlayer[playerId];
        one.games += 1;
        if (started.has(playerId)) {
          one.started += 1;
          one.startPoints += points;
        } else {
          one.benchPoints += points;
        }
      }
    }

    // Given up again before the season was out. The transaction log is the only
    // thing that separates "dropped" from "the season ended".
    for (const playerId of ids) {
      for (const e of history[playerId] ?? []) {
        if (e.season !== season || e.week < fromWeek) continue;
        if (e.action === "drop" && e.ownerSlug === owner) {
          byPlayer[playerId].exit = { kind: "dropped", week: e.week };
          break;
        }
        if (e.action === "trade" && e.fromSlug === owner) {
          byPlayer[playerId].exit = {
            kind: "traded",
            week: e.week,
            tradeId: e.tradeId,
          };
          break;
        }
      }
      const round = keptBy.get(`${season + 1}|${owner}`)?.get(playerId);
      if (round) byPlayer[playerId].kept = { season: season + 1, round };
    }

    const total = blank();
    for (const one of Object.values(byPlayer)) {
      one.startPoints = Number(one.startPoints.toFixed(2));
      one.benchPoints = Number(one.benchPoints.toFixed(2));
      total.games += one.games;
      total.started += one.started;
      total.startPoints += one.startPoints;
      total.benchPoints += one.benchPoints;
    }
    total.startPoints = Number(total.startPoints.toFixed(2));
    total.benchPoints = Number(total.benchPoints.toFixed(2));
    return { byPlayer, total };
  };

  // Which player a traded pick actually became, and for whom. Keyed by the pick
  // as the league names it: whose pick it originally was.
  const pickBecame = new Map<string, DraftPickRecord>();
  for (const p of getDrafts()) {
    if (p.slotOwnerSlug)
      pickBecame.set(`${p.season}|${p.round}|${p.slotOwnerSlug}`, p);
  }

  const out: Record<string, TradeReturn> = {};
  for (const trade of getTrades()) {
    const seasons: TradeSeason[] = [];

    // A pick only pays the team that USED it. One traded on again returned
    // nothing to the side that briefly held it, however good the player was.
    const pickArrivals = new Map<string, string[]>();
    if (!trade.vetoed) {
      for (const leg of trade.legs) {
        if (leg.kind !== "pick" || !leg.toSlug || !leg.pick) continue;
        const made = pickBecame.get(
          `${leg.pick.season}|${leg.pick.round}|${leg.pick.originalSlug}`,
        );
        if (!made || made.ownerSlug !== leg.toSlug) continue;
        const key = `${made.season}|${leg.toSlug}`;
        pickArrivals.set(key, [
          ...(pickArrivals.get(key) ?? []),
          made.playerId,
        ]);
      }
    }

    // Who each owner is still holding, narrowing year by year.
    let holding = new Map<string, string[]>(
      trade.ownerSlugs.map((owner) => [
        owner,
        trade.vetoed
          ? []
          : trade.legs
              .filter(
                (l) => l.kind === "player" && l.toSlug === owner && l.playerId,
              )
              .map((l) => l.playerId as string),
      ]),
    );

    let viaPick = new Map<string, string[]>(
      trade.ownerSlugs.map((o) => [o, []]),
    );
    const lastArrival = Math.max(
      trade.season,
      ...[...pickArrivals.keys()].map((k) => Number(k.split("|")[0])),
    );

    let season = trade.season;
    let fromWeek = trade.week;
    while (
      [...holding.values()].some((ids) => ids.length) ||
      [...viaPick.values()].some((ids) => ids.length) ||
      season <= lastArrival
    ) {
      // A drafted player joins in the season of HIS draft, and from week 1 — the
      // trade week only bounds the players who changed hands that day.
      for (const owner of trade.ownerSlugs) {
        const arriving = pickArrivals.get(`${season}|${owner}`) ?? [];
        if (arriving.length) {
          viaPick.set(owner, [
            ...new Set([...(viaPick.get(owner) ?? []), ...arriving]),
          ]);
        }
      }

      const byOwner: Record<string, TradeSide> = {};
      for (const owner of trade.ownerSlugs) {
        const ids = holding.get(owner) ?? [];
        const picked = viaPick.get(owner) ?? [];
        if (!ids.length && !picked.length) continue;
        const players = tally(season, owner, ids, fromWeek);
        const drafted = tally(season, owner, picked, 1);
        byOwner[owner] = {
          byPlayer: players.byPlayer,
          fromPicks: drafted.byPlayer,
          total: players.total,
          totalWithPicks: sum(players.total, drafted.total),
        };
      }
      if (Object.keys(byOwner).length) {
        seasons.push({ season, partial: season === trade.season, byOwner });
      }

      // THE CHAIN CONTINUES ONLY THROUGH A KEEP. Anyone not retained by the same
      // owner for the next season drops out; when nobody is left the trade has
      // finished paying and there is no further section.
      const survives = (owner: string, ids: string[]) =>
        ids.filter((id) => keptBy.get(`${season + 1}|${owner}`)?.has(id));
      holding = new Map([...holding].map(([o, ids]) => [o, survives(o, ids)]));
      // A player drafted with a traded pick carries on exactly like one received
      // in the trade: keep him and the deal is still paying.
      viaPick = new Map([...viaPick].map(([o, ids]) => [o, survives(o, ids)]));
      season += 1;
      fromWeek = 1;
      // A guard, not a limit anyone will reach: a contract cannot outlive the
      // seasons on file.
      if (season > trade.season + 20) break;
    }

    out[trade.id] = { order: trade.ownerSlugs, seasons };
  }
  return out;
});

/**
 * Which trade moved a pick on again, keyed `season|round|originalOwner|from`.
 *
 * A pick can change hands more than once, and the interesting question on a trade
 * page is "who did they send it to" — answerable only by finding the LATER trade
 * where the same pick left the same owner.
 */
export const getPickHandoffs = once((): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const trade of getTrades()) {
    for (const leg of trade.legs) {
      if (leg.kind !== "pick" || !leg.pick || !leg.fromSlug) continue;
      const key = `${leg.pick.season}|${leg.pick.round}|${leg.pick.originalSlug}|${leg.fromSlug}`;
      // Trades are oldest first, so the FIRST match is the handoff that followed
      // the trade being looked at. A later one would be a different owner's.
      out[key] ??= trade.id;
    }
  }
  return out;
});

/** Every completed trade, oldest first. Vetoed and withdrawn ones never reach here. */
export const getTrades = (): Trade[] => load("derived/trades.json", []);

/**
 * Seasons that have a `/history/<season>/` page.
 *
 * MIRRORS THAT PAGE'S `generateStaticParams`, which builds only finalized
 * seasons — so an in-progress one has no page. Trades now reach the site while
 * their season is still being played, and every surface that stamps a trade with
 * its year was linking straight into a 404.
 *
 * Passed to the client trade components as data, since they cannot call this.
 */
export const seasonsWithPages = once((): number[] =>
  getSeasons()
    .filter((s) => s.finalized)
    .map((s) => s.season),
);

/**
 * Everyone credited with each trade, GROUPED BY SIDE and aligned to
 * `Trade.ownerSlugs`.
 *
 * `Trade.ownerSlugs` IS THE LIST OF PARTIES, and a party is a TEAM — it drives
 * the card's columns, so a co-owned team must appear there once or a two-team
 * deal grows a third column and gets badged "3-team". But co-owners are
 * first-class everywhere else here, and matching on the parties alone meant
 * Katie's and Maddy's pages reported no trades while their teams had made eight
 * and three. The two jobs are different, so they get different lists.
 *
 * GROUPED, NOT FLATTENED, and that is the whole point of the shape. A flat list
 * of credited people cannot tell "both were in this deal" from "both are on the
 * same side of it", so the Jaymie-vs-Katie head-to-head claimed eight trades
 * between two people who co-own one team and have never traded with anybody but
 * together.
 *
 * Expanded through the SEASON'S standings row, not a current roster: who co-owned
 * a team is a fact about that year, and a partnership that has since ended still
 * made the trade.
 */
export const getTradeParties = once((): Record<string, string[][]> => {
  const team = new Map<string, string[]>();
  for (const s of getSeasons()) {
    for (const row of s.standings)
      team.set(`${s.season}:${row.ownerSlug}`, row.ownerSlugs);
  }
  return Object.fromEntries(
    getTrades().map((t) => [
      t.id,
      t.ownerSlugs.map((party) => team.get(`${t.season}:${party}`) ?? [party]),
    ]),
  );
});

/**
 * What a traded draft pick turned into, keyed `season:round:originalOwner`.
 *
 * ONLY FOR DRAFTS THAT HAVE HAPPENED. A pick traded for a future year has no
 * outcome yet, and the key is simply absent — callers render the pick alone
 * rather than inventing one.
 *
 * Keyed on the ORIGINAL owner because that is how a pick is identified once it
 * moves: "Reagan's 2026 4th" is the same pick whoever is holding it, and
 * `slotOwnerSlug` on a draft pick is that same original owner.
 */
export const getPickOutcomes = once((): Record<string, DraftPickRecord> =>
  Object.fromEntries(
    getDrafts()
      .filter((p) => p.slotOwnerSlug)
      .map((p) => [`${p.season}:${p.round}:${p.slotOwnerSlug}`, p]),
  ),
);
export const getPlayerHistory = (): Record<string, PlayerTransaction[]> =>
  load("derived/player-history.json", {});

export const getRecords = (): LeagueRecords =>
  load("derived/records.json", {
    weeklyHigh: [],
    weeklyLow: [],
    playerHigh: [],
    biggestBlowout: [],
    narrowestWin: [],
    highestCombined: [],
    lowestCombined: [],
  });

export const getKeepers = (): {
  perSeason: SeasonKeepers[];
  final: KeeperContract[];
} => load("derived/keepers.json", { perSeason: [], final: [] });

export interface LeagueFeatures {
  /** Keeper contracts, the keeper tracker, keeper history. */
  keepers: boolean;
  /** ADP capture, and the surplus-value column that depends on it. */
  adp: boolean;
  /** Pre-Sleeper seasons imported from archived ESPN pages. */
  espnImport: boolean;
  /**
   * The lowest-scoring team of each regular-season week does a punishment, so
   * the site marks who it was. Presentational only — the low scorer is a fact
   * either way, and derive records it for every league.
   */
  weeklyLowPunishment: boolean;
  /**
   * Whoever finishes last for the whole season does a punishment, and the
   * league keeps a record of it.
   *
   * INDEPENDENT OF `weeklyLowPunishment`, and the commoner of the two. A league
   * with only this gets NO punishments tab — one record a year does not fill a
   * page — so it surfaces on the season and history pages instead.
   */
  seasonPunishment: boolean;
}
export interface LeagueConfig {
  slug: string;
  name: string;
  shortName: string;
  features: LeagueFeatures;
  knownLeagueIds: Record<string, string>;
  /** Per-season ESPN league ids. See lib/league-ref. */
  espnLeagueIds?: Record<string, string>;
  /** Cloudinary cloud, for punishment media. Public by construction. */
  cloudinaryCloudName?: string;
  /** Unsigned upload preset; empty means the feature is not configured. */
  cloudinaryUploadPreset?: string;
  /** Owner slug allowed to log completions; absent means nobody can. */
  commissioner?: string;
  /** Apps Script `/exec` URL fronting this league's Google Sheet. See below. */
  appsScriptEndpoint?: string;
  /** Extra deployments of the same project; see `lib/leagues.ts`. */
  appsScriptEndpoints?: string[];
  /** The same sheet, read directly through the Sheets API. See below. */
  punishmentsSpreadsheetId?: string;
}
export const getConfig = (): LeagueConfig =>
  JSON.parse(readFileSync(join(CONFIG, "league.json"), "utf8"));

/**
 * Where the punishment tracker reads from, and whether that is real.
 *
 * ONE ENDPOINT, MANY FUNCTIONS. The Apps Script web app is a dispatcher: one
 * `/exec` URL for the whole sheet, with `func` naming the call and `league`
 * naming whose data to read. So the config holds the bare script URL and every
 * caller appends its own query — a second reader later is a new `func`, not a
 * new deployment and not a new config key.
 *
 * ONE CODE PATH FOR MOCK AND REAL. The bundled sample is served from
 * `public/mock/` in exactly the shape the endpoint returns, so pointing the
 * tracker at the real sheet is a one-line config change and no component learns
 * which it got. Badged either way — a mocked surface renders identically to a
 * real one, which is the whole reason `<MockBadge />` exists.
 *
 * The URL is public by construction: a static site has to ship it in its
 * JavaScript. Fine for reads. When the write endpoints land they will need their
 * own shared secret, because anyone reading the page source can POST to it.
 *
 * READS SKIP APPS SCRIPT when `sheet` is set — the spreadsheet id from config
 * plus the API key from the build environment. Both are needed, and with either
 * missing it is null and reads fall back to `srcs`, so a checkout without the
 * key still loads the real feed. Writes go to `endpoints` regardless; see
 * `lib/sheets-read.ts` for why the split falls there.
 */
export function punishmentsSource(): {
  /** Fully-formed GET URLs, one per deployment — or the bundled sample. */
  srcs: string[];
  /** The bare `/exec` URLs for writes, aligned with `srcs`. Empty means mock. */
  endpoints: string[];
  /** Read the sheet directly instead of `srcs`; null means do not. */
  sheet: SheetSource | null;
  league: string;
  isMock: boolean;
} {
  const cfg = getConfig();
  // Several deployments of one project, tried in turn. See `lib/apps-script.ts`
  // for why that is redundancy rather than load balancing.
  const endpoints = [cfg.appsScriptEndpoint, ...(cfg.appsScriptEndpoints ?? [])]
    .map((e) => e?.trim())
    .filter((e): e is string => Boolean(e));
  const spreadsheetId = cfg.punishmentsSpreadsheetId?.trim();
  const apiKey = process.env.NEXT_PUBLIC_SHEETS_API_KEY?.trim();
  const sheet =
    spreadsheetId && apiKey ? { spreadsheetId, apiKey, league: LEAGUE } : null;
  if (!endpoints.length && !sheet) {
    return {
      srcs: [withBasePath(`/mock/${LEAGUE}.punishments.json`)],
      endpoints: [],
      sheet: null,
      league: LEAGUE,
      isMock: true,
    };
  }
  // No `season`: the tracker's season switcher works off the whole feed, so one
  // fetch serves every year rather than a round trip per tab.
  const query = `func=getWeeklyPunishments&league=${encodeURIComponent(LEAGUE)}`;
  return {
    srcs: endpoints.map((e) => `${e}${e.includes("?") ? "&" : "?"}${query}`),
    endpoints,
    sheet,
    league: LEAGUE,
    isMock: false,
  };
}

/**
 * The rules the current keeper cycle runs under.
 *
 * INHERITS FORWARD, exactly as `rulesFor()` in derive does — a season with no
 * file of its own carries the last one forward, so a new year is not a manual
 * chore that breaks the build when forgotten. Kept to the two fields the site
 * needs; derive owns the full shape and validates it.
 */
export const getRules = once((): { draftRounds: number; teams: number } => {
  const dir = join(CONFIG, "rules");
  const want = keeperCycleSeason();
  const years = (existsSync(dir) ? readdirSync(dir) : [])
    .map((f) => Number(f.replace(".json", "")))
    .filter((y) => Number.isFinite(y) && y <= want)
    .sort((a, b) => b - a);
  for (const y of years) {
    const file = join(dir, `${y}.json`);
    if (existsSync(file)) {
      const r = JSON.parse(readFileSync(file, "utf8")) as {
        draftRounds?: number;
        teams?: number;
      };
      return { draftRounds: r.draftRounds ?? 17, teams: r.teams ?? 10 };
    }
  }
  return { draftRounds: 17, teams: 10 };
});

/** How a season is shaped: when the regular season ends and how the playoffs run. */
export interface SeasonFormat {
  regularSeasonWeeks: number;
  playoffWeekStart: number;
  finalWeek: number;
  playoffTeams: number;
  playoffRounds: number;
}

/**
 * The season's format, from `rules/<year>.json`.
 *
 * INHERITS FORWARD like every rules lookup: a season with no file of its own
 * takes the most recent earlier one, which is what lets the season being played
 * be described before anybody writes its file. Null only for a season older than
 * every rules file. The defaults are the shape every league here plays — 14
 * weeks, six teams, three one-week rounds — for a file that omits a key.
 */
export const getSeasonFormat = (season: number): SeasonFormat | null => {
  const dir = join(CONFIG, "rules");
  const year = (existsSync(dir) ? readdirSync(dir) : [])
    .map((f) => Number(f.replace(".json", "")))
    .filter((y) => Number.isFinite(y) && y <= season)
    .sort((a, b) => b - a)[0];
  if (year == null) return null;
  const r = JSON.parse(readFileSync(join(dir, `${year}.json`), "utf8")) as Partial<SeasonFormat>;
  const regularSeasonWeeks = r.regularSeasonWeeks ?? 14;
  const playoffWeekStart = r.playoffWeekStart ?? regularSeasonWeeks + 1;
  return {
    regularSeasonWeeks,
    playoffWeekStart,
    finalWeek: r.finalWeek ?? playoffWeekStart + 2,
    playoffTeams: r.playoffTeams ?? 6,
    playoffRounds: r.playoffRounds ?? 3,
  };
};

/**
 * When `season`'s draft finished (epoch ms), or null if it has not run.
 *
 * The moment `resolveKeepers` takes its roster snapshot for a season still
 * being played: the draft is in the committed contracts, nothing after it is.
 * So the live keeper layer applies only moves made AFTER this — replaying a
 * preseason pickup on top of a contract that already includes the draft would
 * wipe out a keep the draft recorded.
 */
export const getDraftCompletedAt = (season: number): number | null => {
  const d = load<{ status?: string; last_picked?: number | null } | null>(`raw/${season}/draft.json`, null);
  return d?.status === "complete" && d.last_picked ? d.last_picked : null;
};

/**
 * How a season seeds, for the clinching scenarios: the tiebreaker after wins,
 * and how many top seeds skip the first round.
 *
 * From the same inherited rules file as `getSeasonFormat`. `firstRoundByes`
 * falls back to what the bracket implies — 2^rounds − playoff teams — and the
 * tiebreaker to points for, which is what every league here has always used.
 */
export const getSeedingRules = (
  season: number,
): { tiebreaker: string; byes: number } | null => {
  const dir = join(CONFIG, "rules");
  const year = (existsSync(dir) ? readdirSync(dir) : [])
    .map((f) => Number(f.replace(".json", "")))
    .filter((y) => Number.isFinite(y) && y <= season)
    .sort((a, b) => b - a)[0];
  if (year == null) return null;
  const r = JSON.parse(readFileSync(join(dir, `${year}.json`), "utf8")) as {
    seedingTiebreaker?: string;
    firstRoundByes?: number;
    playoffTeams?: number;
    playoffRounds?: number;
  };
  const implied = Math.max(0, 2 ** (r.playoffRounds ?? 3) - (r.playoffTeams ?? 6));
  return { tiebreaker: r.seedingTiebreaker ?? "points-for", byes: r.firstRoundByes ?? implied };
};

/** A lineup shape as a comparable key: slots sorted, ESPN's D/ST read as Sleeper's DEF. */
const lineupKey = (positions: readonly string[]): string =>
  positions
    .map((p) => (p === "D/ST" ? "DEF" : p))
    .sort()
    .join(",");

export interface ScoreRecord {
  points: number;
  ownerSlug: string;
  season: number;
  week: number;
}

/**
 * The league's record single-week team scores, highest and lowest, for the
 * clinching scenarios' "impossible" bar — counting ONLY weeks that could
 * happen under `season`'s rules.
 *
 * THREE FILTERS, because a record set under different conditions says nothing
 * about what is possible now:
 *
 * - SAME STARTING LINEUP as `season`. Den Ops started nine until 2024 and ten
 *   since (a second FLEX), so a nine-man week is a different game. Compared as
 *   a multiset of slots, ESPN's D/ST being Sleeper's DEF.
 * - A FULL LINEUP — every slot filled. An empty slot is a team not trying.
 * - NOBODY WHO DID NOT PLAY: no starter on a bye, and none the stats feed marks
 *   as having sat out (`didNotPlay`, which both providers record). Den Ops'
 *   all-time low of 8.50 was a lineup like that, and it widened the bar by
 *   twenty points a week.
 *
 * Every kind of game, a multi-week matchup split into its weeks. A week with
 * no lineup on record cannot be checked, so it is left out. Null when nothing
 * qualifies.
 */
export function getScoreRecords(season: number): { high: ScoreRecord; low: ScoreRecord } | null {
  const shape = getRosterPositions(season);
  if (!shape.length) return null;
  const want = lineupKey(shape);
  const shapeOk = new Map<number, boolean>();
  let high: ScoreRecord | null = null;
  let low: ScoreRecord | null = null;
  for (const m of getAllMeetings()) {
    if (!shapeOk.has(m.season)) shapeOk.set(m.season, lineupKey(getRosterPositions(m.season)) === want);
    if (!shapeOk.get(m.season)) continue;
    for (const w of m.weeks ?? [{ week: m.week ?? 0, a: m.a, b: m.b }]) {
      for (const side of [w.a, w.b]) {
        const starters = side.starters ?? [];
        if (starters.length !== shape.length || starters.some((id) => !id || id === "0")) continue;
        const sat = new Set(side.didNotPlay ?? []);
        if (starters.some((id) => sat.has(id) || onBye(m.season, w.week, id, side.playerPoints?.[id] ?? 0))) continue;
        const rec = { points: side.points, ownerSlug: side.ownerSlug, season: m.season, week: w.week };
        if (!high || rec.points > high.points) high = rec;
        if (!low || rec.points < low.points) low = rec;
      }
    }
  }
  return high && low ? { high, low } : null;
}

/**
 * Feature flags for the league this build serves.
 *
 * Gates whole subsystems rather than scattering `if (slug === ...)` — a redraft
 * league should not show a Keepers tab at all, and asking "does this league keep
 * players" reads better than asking which league it is.
 */
/**
 * Site-relative path to this league's avatar, or null if it has none.
 *
 * Downloaded by `npm run sync` into `public/avatars/<slug>.<ext>` rather than
 * hotlinked from Sleeper's CDN — this is the favicon, and a Sleeper outage should
 * not blank the tab icon of a site that otherwise needs no server.
 *
 * The extension varies by league because Sleeper stores whatever was uploaded, so
 * it is probed rather than assumed.
 */
export function leagueAvatar(): string | null {
  for (const ext of ["png", "jpg", "gif"]) {
    if (
      existsSync(join(process.cwd(), "public", "avatars", `${LEAGUE}.${ext}`))
    ) {
      return `/avatars/${LEAGUE}.${ext}`;
    }
  }
  return null;
}

export const features = (): LeagueFeatures => getConfig().features;

/** `"Records"` -> `"Records · Den Ops"`, so no page hardcodes a league name. */
export const pageTitle = (name: string): string =>
  `${name} · ${getConfig().shortName}`;

/**
 * Everyone credited with a team-season, for a placement tile or headline.
 *
 * `SeasonSummary.champion` (and runnerUp/thirdPlace/lastPlace) is the PRIMARY
 * owner only, because a placement is a property of a team and a team has one
 * franchise key. But a co-owned team has two people who share the title equally,
 * and naming one of them is simply wrong.
 *
 * Co-owned teams render as first names ("Robbie & Thomas") because these tiles
 * are narrow; a solo owner keeps their full name, which fits.
 */
/**
 * The team-season this owner was part of, co-owned or not.
 *
 * `StandingsRow.ownerSlug` is only the PRIMARY owner, so matching on it alone
 * hides a co-owner's own seasons from their profile — Lauren co-owned 2021-23
 * with Olivia and those years vanished from her season-by-season table while
 * still appearing in her finish chart, which reads the credit list.
 */
export function teamSeasonFor<
  T extends { ownerSlug: string; ownerSlugs: string[] },
>(standings: T[], slug: string): T | undefined {
  return standings.find((r) =>
    (r.ownerSlugs?.length ? r.ownerSlugs : [r.ownerSlug]).includes(slug),
  );
}

export function creditedNames(
  standings: Array<{ ownerSlug: string; ownerSlugs: string[] }>,
  primarySlug: string | null | undefined,
  fallback = "—",
): string {
  if (!primarySlug) return fallback;
  const owners = getOwnerMap();
  const row = standings.find((r) => r.ownerSlug === primarySlug);
  const slugs = row?.ownerSlugs?.length ? row.ownerSlugs : [primarySlug];
  if (slugs.length === 1) return owners.get(slugs[0])?.name ?? fallback;
  return slugs.map((sl) => owners.get(sl)?.firstName ?? sl).join(" & ");
}

export const getOwnerMap = once(
  (): Map<string, Owner> => new Map(getOwners().map((o) => [o.slug, o])),
);

/**
 * Provider user id -> owner slug, for the live layer.
 *
 * COVERS BOTH VOCABULARIES. Sleeper names a person with a numeric user id and
 * ESPN with a SWID, and a league can have seasons on each, so one map holds
 * both — the ids cannot collide, and a lookup does not need to know which
 * service it is talking to.
 *
 * Built here rather than at each call site: six pages were assembling their own
 * copy from `o.userId` alone, which meant adding ESPN would have been six edits
 * and the seventh page would have been missed.
 */
export const getUserIdToSlug = once((): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const o of getOwners()) {
    if (o.userId) out[o.userId] = o.slug;
    // Upper-cased because ESPN is inconsistent about SWID casing between the
    // member list and a team's `owners` array.
    for (const id of o.espnIds ?? []) out[id.toUpperCase()] = o.slug;
  }
  return out;
});

/**
 * season -> where that season's live data comes from.
 *
 * The one place that decides Sleeper vs ESPN for a league. See lib/league-ref.
 */
export const getLeagueRefs = once((): Record<string, LeagueRef> =>
  refsBySeason(getConfig()),
);

/**
 * The same providers the browser uses.
 *
 * Build-time and client-side live data went through two separate Sleeper
 * clients that had to be kept in step by hand; they are now one implementation
 * called from two places, which is why `getLiveSeason` below is thin.
 */
const LIVE_PROVIDERS: Record<Provider, LiveProvider> = {
  sleeper: sleeperProvider,
  espn: espnProvider,
};

// ---------------------------------------------------------------------------
// Live (in-progress) season
// ---------------------------------------------------------------------------

export type { LiveMatchup, LiveSeason, LiveTeam } from "./types.ts";

/**
 * Fetches the in-progress season at build time.
 *
 * Never throws: a Sleeper outage during a scheduled rebuild should ship a site
 * with history intact and the live panel hidden, not fail the deploy.
 */
/**
 * How many weeks the season runs to — the regular season plus however many
 * playoff rounds the league plays, taken from the last FINISHED season.
 *
 * 17 is the NFL's own ceiling and the fallback for a league with nothing
 * finished yet. One definition, because the season page, the schedule below and
 * the matchup pages must all agree about how long a year is.
 */
export const seasonWeekCount = once((): number => {
  const last = getSeasons()
    .filter((s) => s.finalized)
    .sort((a, b) => b.season - a.season)[0];
  if (!last) return 17;
  const weeks = getMatchupHistory()
    .filter((m) => m.season === last.season)
    .map((m) => m.week);
  return Math.max(last.regularSeasonWeeks, ...weeks, 0) || 17;
});

/** One fixture in the season being played, whether or not it has been played. */
export interface ScheduledGame {
  season: number;
  week: number;
  /** Owner slugs, in the order the provider listed them. */
  a: string;
  b: string;
  /** `meetingId`, so it matches the matchup page's route and every link to it. */
  id: string;
  /**
   * The score, once the week is FULLY SCORED. Null while the game is unplayed or
   * still in progress — a partial score is not a result, and a head-to-head
   * record built from one would move on a Sunday afternoon.
   */
  aPoints: number | null;
  bPoints: number | null;
}

/**
 * The in-progress season's WHOLE fixture list, fetched at build time.
 *
 * This is what lets a game that has not been played have a page: derive only
 * builds finalized seasons, so without it `/matchups/<id>/` exists for history
 * and nothing else, and every link to this week's games is a 404.
 *
 * THE PAGE SET THEREFORE DEPENDS ON A NETWORK CALL, which is worth being
 * clear-eyed about — it is the only thing here that does. If a provider is
 * unreachable during a build, the upcoming matchup pages are simply not emitted
 * that time round and reappear on the next one. Nothing links to a missing page,
 * because the same list is handed to the components that draw the links; the
 * cost is a shared URL 404ing until the next build rather than a broken site.
 *
 * Memoised, since several pages ask for it in one build.
 */
let schedulePromise: Promise<ScheduledGame[]> | null = null;
export function getLiveSchedule(): Promise<ScheduledGame[]> {
  schedulePromise ??= (async () => {
    try {
      const live = await getLiveSeason();
      if (!live || live.unavailable || !live.teams.length) return [];
      const ref = getLeagueRefs()[String(live.season)];
      const provider = ref ? LIVE_PROVIDERS[ref.provider] : null;
      if (!ref || !provider) return [];

      const slugOf = new Map(live.teams.map((t) => [t.rosterId, t.ownerSlug]));
      const byWeek = await provider.seasonGames(ref.id, live.season, seasonWeekCount());
      // The same finalization signal the archive uses. See `LiveSeason.lastScoredLeg`.
      const scoredThrough = live.lastScoredLeg ?? 0;

      const out: ScheduledGame[] = [];
      for (const [week, games] of Object.entries(byWeek)) {
        for (const g of games) {
          const [x, y] = g.sides;
          const a = x && slugOf.get(x.rosterId);
          const b = y && slugOf.get(y.rosterId);
          // A side whose roster is not in the standings cannot be named, and an
          // unnamed side has no id — skip rather than emit `roster-3`.
          if (!a || !b) continue;
          const wk = Number(week);
          const done = wk <= scoredThrough;
          out.push({
            season: live.season,
            week: wk,
            a,
            b,
            id: meetingId(live.season, wk, a, b),
            aPoints: done ? x.points : null,
            bPoints: done ? y.points : null,
          });
        }
      }
      return out;
    } catch {
      // Same rule as `getLiveSeason`: a third party being down must not fail a build.
      return [];
    }
  })();
  return schedulePromise;
}

/**
 * Games of the season being played that are FINISHED, as `Meeting`s.
 *
 * So a head-to-head record counts what has happened rather than what has been
 * archived. `getMeetings()` reads derived data, which only covers finalized
 * SEASONS — meaning two teams could play in week 3 and the rivalry page would
 * still say they had met fifteen times until the following January.
 *
 * Shaped as `Meeting` so it concatenates straight onto `getMeetings()`, and
 * NEWEST FIRST to match it — `seriesStreak` walks that order and would report the
 * wrong end of the season otherwise.
 *
 * Lineups are absent (`hasLineups: false`): the scoreboard has the totals, and
 * per-player detail for an unarchived week is not published anywhere this reads.
 */
export async function getLiveMeetings(): Promise<Meeting[]> {
  const played = (await getLiveSchedule()).filter(
    (g) => g.aPoints != null && g.bPoints != null,
  );
  const side = (slug: string, points: number): MeetingSide => ({
    ownerSlug: slug,
    points,
    starters: [],
    playerPoints: {},
  });
  return played
    .sort((x, y) => y.week - x.week)
    .map((g) => ({
      id: g.id,
      season: g.season,
      week: g.week,
      // Regular season until the league's own regular season ends; the postseason
      // shape is not known until seeding is, and nothing here needs it sooner.
      kind: "regular" as const,
      label: null,
      a: side(g.a, g.aPoints as number),
      b: side(g.b, g.bPoints as number),
      hasLineups: false,
    }));
}

/**
 * Every meeting between two owners, INCLUDING the season being played.
 *
 * The one entry point for a rivalry, so no surface can quietly disagree about
 * whether this year counts. Ordering is newest first throughout.
 */
export async function getMeetingsToDate(a: string, b: string): Promise<Meeting[]> {
  const archived = getMeetings(a, b);
  /**
   * THE ARCHIVED COPY WINS, and there can now be one.
   *
   * A finished week reaches derive within a day, so for that day a game is
   * BOTH in the live scoreboard and in the record book. Concatenating the two
   * listed it twice — the rivalry gained a phantom game, and React reported
   * duplicate keys because `meetingId` rightly gives the same id to both.
   *
   * The live copy is the lesser of the two: `getLiveMeetings` builds it from
   * the scoreboard, so `hasLineups` is false and the per-player detail is
   * empty. It exists to cover the gap before the archive catches up, and the
   * moment it has, it has nothing left to add.
   */
  const have = new Set(archived.map((m) => m.id));
  const live = (await getLiveMeetings()).filter(
    (m) =>
      !have.has(m.id) &&
      ((m.a.ownerSlug === a && m.b.ownerSlug === b) ||
        (m.a.ownerSlug === b && m.b.ownerSlug === a)),
  );
  // Oriented so `a` is always the caller's first argument, which is what every
  // tally and record string downstream assumes.
  const oriented = live.map((m) =>
    m.a.ownerSlug === a ? m : { ...m, a: m.b, b: m.a },
  );
  return [...oriented, ...archived];
}

/**
 * Sleeper player id -> current NFL team, narrowed to this league.
 *
 * Shipped to the browser so the Sleeper provider can say which NFL teams a side
 * has STARTED, which is what lets a matchup settle on Sunday night rather than
 * Tuesday — see `useMatchupSettled`. ESPN needs none of this; it puts the pro
 * team on the roster entry itself.
 *
 * About 5KB a league. Players with no team (free agents, the retired) are left
 * out rather than sent as null: an absent id and a null team mean the same thing
 * to the caller, which is "cannot resolve this one".
 */
export const getPlayerTeams = once((): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [id, meta] of Object.entries(getPlayers())) {
    if (meta.team) out[id] = meta.team;
  }
  return out;
});

/** Memoised across the build — several pages ask, and it is a network call. */
let livePromise: Promise<LiveSeason | null> | null = null;
export function getLiveSeason(): Promise<LiveSeason | null> {
  livePromise ??= loadLiveSeason();
  return livePromise;
}

async function loadLiveSeason(): Promise<LiveSeason | null> {
  const empty = (season: number): LiveSeason => ({
    season,
    week: 0,
    displayWeek: 0,
    seasonType: "off",
    status: "unknown",
    teams: [],
    matchups: [],
    unavailable: true,
    lastScoredLeg: null,
  });

  try {
    const refs = getLeagueRefs();
    const userIdToSlug = getUserIdToSlug();
    // No baked page exists yet, so the providers resolve owners the other way,
    // through `userIdToSlug`. See `primaryOf` in each of them.
    const ctx = {
      slugByRoster: new Map<number, string>(),
      userIdToSlug,
      teamByPlayer: getPlayerTeams(),
    };

    // Only the services that could own the season being played, and each in its
    // own try — a third party being unreachable must not stop the league's real
    // provider being asked. See `candidateProviders`.
    for (const name of candidateProviders(refs)) {
      try {
        const provider = LIVE_PROVIDERS[name];
        const state = await provider.state();
        if (!state) continue;
        const ref = refs[String(state.season)];
        if (!ref || ref.provider !== name) continue;

        // If this season is already finalized in committed data, nothing is live.
        if (getSeasons().some((s) => s.season === state.season && s.finalized))
          return null;

        const live = await provider.season(ref.id, state, ctx);
        // The league exists this year but the service had nothing to say — a
        // placeholder, not a null, so the page knows the season has begun.
        return live ?? empty(state.season);
      } catch {
        // Try the next one.
      }
    }
    return null;
  } catch {
    // Swallow deliberately — see docstring.
    return null;
  }
}

// ---------------------------------------------------------------------------
// ADP
// ---------------------------------------------------------------------------

export interface AdpEntry {
  rank: number;
  name: string;
  team: string | null;
  consensus: number | null;
  /** Sleeper ADP as an overall pick number, e.g. 15.4. */
  sleeper: number | null;
  playerId: string | null;
  position: string | null;
  /** `sleeper` converted to a round for this league's size. */
  round: number | null;
}

export interface AdpSnapshot {
  season: number;
  source: string;
  frozen: boolean;
  capturedAt: string;
  leagueTeams: number;
  entries: AdpEntry[];
}

/**
 * ADP for the upcoming season, keyed by Sleeper player_id.
 *
 * Two files with different authority: `<season>.json` is the frozen snapshot
 * that actually revalues expired contracts (bylaws 1.7.2.2.1), and `live.json`
 * is refreshed on every build purely so the UI can show current market value
 * before the deadline locks anything in.
 *
 * Baked at build time rather than fetched in the browser — beatadp sends no
 * CORS headers, so a client-side fetch is blocked outright, and the page is
 * 826KB of HTML that no one should download to read one column.
 */
/**
 * The season the keeper cycle is currently pricing.
 *
 * A DRAFT ADVANCES IT, NOT A FINISHED SEASON. `resolveKeepers` rolls every
 * contract onto the next year the moment a draft completes, so from the day the
 * 2026 draft is archived the board is quoting what it costs to keep in 2027 —
 * five months before the 2026 season ends. Deriving this from finished seasons
 * alone left it a year behind for that whole stretch.
 */
export const keeperCycleSeason = (): number =>
  Math.max(
    0,
    ...getSeasons().map((s) => s.season),
    ...getDrafts().map((d) => d.season),
  ) + 1;

/**
 * The market, and whether it is still moving.
 *
 * LIVE BY DEFAULT, FROZEN ONLY INSIDE THE LOCK WINDOW. Bylaws 1.7.2.2.1 fix ADP
 * a week before the keeper deadline, and it must stay fixed until that draft has
 * run — a market that kept moving would change keeper costs after the deadline
 * they were decided against.
 *
 * NO DATES ARE COMPARED HERE, and that is the point. The frozen file simply does
 * not exist until the lock is taken, and `keeperCycleSeason()` steps forward the
 * moment the draft is archived — so the same two lines give live ADP before the
 * lock, the frozen snapshot through the window, and live ADP again for the next
 * cycle, with nothing to schedule or expire.
 *
 * DISPLAY ONLY. `derive` never reads ADP, so refreshing it daily cannot move a
 * committed keeper contract; the only thing that changes is the market column
 * beside it.
 */
/**
 * The CURRENT market, ignoring the bylaw lock.
 *
 * `getAdp()` deliberately switches to the frozen snapshot inside the lock window,
 * because keeper COSTS have to be decided against a market that stops moving —
 * bylaws 1.7.2.2.1. The Scenario Lab is asking a different question: what would
 * happen if the draft ran now. Freezing that would leave it quoting a market
 * several days stale while the board it is projecting moves underneath it.
 *
 * SO THIS IS FOR PLANNING SURFACES ONLY. Anything that prices a contract — the
 * keeper board, an owner page, `costRound` for an expired contract — must keep
 * using `getAdp()`, or the number a team is held to would change after the
 * deadline it was set for.
 */
export const getLiveAdp = once((): { byPlayer: Map<string, AdpEntry>; capturedAt: string | null } => {
  const snapshot = load<AdpSnapshot | null>("adp/live.json", null);
  const byPlayer = new Map<string, AdpEntry>();
  for (const e of snapshot?.entries ?? []) if (e.playerId) byPlayer.set(e.playerId, e);
  return { byPlayer, capturedAt: snapshot?.capturedAt ?? null };
});

export function getAdp(): {
  byPlayer: Map<string, AdpEntry>;
  frozen: boolean;
  capturedAt: string | null;
  season: number | null;
} {
  const season = keeperCycleSeason();
  const frozen = load<AdpSnapshot | null>(`adp/${season}.json`, null);
  const snapshot = frozen ?? load<AdpSnapshot | null>("adp/live.json", null);

  const byPlayer = new Map<string, AdpEntry>();
  for (const e of snapshot?.entries ?? []) {
    if (e.playerId) byPlayer.set(e.playerId, e);
  }
  return {
    byPlayer,
    frozen: Boolean(frozen),
    capturedAt: snapshot?.capturedAt ?? null,
    season: snapshot?.season ?? null,
  };
}

/**
 * `season:week:slugA-slugB` -> the matchup page that covers it.
 *
 * A MULTI-WEEK MATCHUP HAS ONE PAGE, keyed by its FIRST week. So a record set in
 * week 17 of a two-week final belongs to the week-16 page, and building the id
 * straight from the record's own week links to a page that was never generated —
 * which is exactly what four rows on the record book were doing.
 */
export const getMatchupPageIds = once((): Map<string, string> => {
  const out = new Map<string, string>();
  for (const m of getMatchupHistory()) {
    const id = meetingId(m.season, m.week, m.home.ownerSlug, m.away.ownerSlug);
    const key = (week: number) =>
      `${m.season}:${week}:${[m.home.ownerSlug, m.away.ownerSlug].sort().join("-")}`;
    out.set(key(m.week), id);
    for (const w of m.weeks ?? []) out.set(key(w.week), id);
  }
  return out;
});

/** The matchup page covering this week for these two owners, if one exists. */
export const matchupPageId = (
  season: number,
  week: number,
  a: string,
  b: string | null | undefined,
): string | null =>
  b
    ? (getMatchupPageIds().get(
        `${season}:${week}:${[a, b].sort().join("-")}`,
      ) ?? null)
    : null;

/** One matchup between two owners, from either data era. */
export interface Meeting {
  /** Stable URL key: "<season>-<week>-<slugA>-vs-<slugB>", slugs sorted. */
  id: string;
  season: number;
  week: number | null;
  kind: "regular" | "playoff" | "consolation";
  /** Bracket/game label where one exists, e.g. "Championship" or "GmC7". */
  label: string | null;
  a: MeetingSide;
  b: MeetingSide;
  /** Sleeper matchups carry lineups; imported ESPN games carry only scores. */
  hasLineups: boolean;
  /**
   * Per-week detail when the matchup spanned more than one week.
   *
   * ONE MEETING, SEVERAL WEEKS. The series counts it once and `a`/`b` carry the
   * totals that decided it; this is what lets the page show each week's lineup
   * rather than pretending the whole thing was played in an afternoon.
   */
  weeks?: Array<{ week: number; a: MeetingSide; b: MeetingSide }>;
}

export interface MeetingSide {
  ownerSlug: string;
  points: number;
  starters: string[];
  playerPoints: Record<string, number>;
  /** Rostered players whose NFL team played without them. See `MatchupSide`. */
  didNotPlay?: string[];
}

/**
 * Stable, readable key for one game.
 *
 * Owner slugs rather than Sleeper's matchup_id, which is only unique within a
 * week and would silently collide across seasons. Sorted so both directions
 * resolve to the same page.
 */
/**
 * The chip a postseason game wears.
 *
 * ONLY FIVE EXIST — Championship, 3rd place, Toilet bowl, Playoffs,
 * Consolation — and every other postseason game is "Consolation". Naming each
 * rung of a ladder ("5th place", "7th place", "9th place", "11th place") filled
 * the record book and every head-to-head list with labels nobody reads as
 * meaningful: finishing 9th is not an achievement anyone is tracking, and
 * neither is 5th. Only a trophy, a bronze medal and the bottom get a name.
 *
 * @param places  `placesFor` — [winner's place, loser's place] — or null for a
 *                game that settled no particular finish.
 * @param teams   league size, which is what makes a place "last".
 * @param winners whether the game sat in the WINNERS bracket. This is the only
 *                thing separating "Playoffs" from "Consolation" once placements
 *                are handled: `Matchup.kind` follows the bracket too, but a
 *                bracket lookup is exact where a kind is a guess.
 */
function placementLabel(
  places: readonly number[] | null,
  teams: number,
  winners: boolean,
): string {
  if (!places) return winners ? "Playoffs" : "Consolation";
  // Read as a SET, never positionally. `placesFor` is [winner's place, loser's
  // place], and which side takes the worse finish depends on the format:
  // Sleeper's losers bracket is INVERTED so its winner drops to last, while an
  // ESPN consolation ladder is ordinary so its loser does. Reading `places[0]`
  // saw the first case and missed the second — every ESPN season labelled its
  // last-place game "11th place" instead of "Toilet bowl".
  const best = Math.min(...places);
  const worst = Math.max(...places);
  if (best === 1) return "Championship";
  // BEFORE the ordinal, because in a small enough league the 3rd-place game is
  // also the last-place game, and "Toilet bowl" is the truer name for it.
  if (worst >= teams) return "Toilet bowl";
  if (best === 3) return "3rd place";
  return "Consolation";
}

/**
 * What a postseason matchup decided, taken from that season's bracket.
 *
 * Sleeper's weekly matchups carry no placement, so a playoff week is otherwise
 * indistinguishable from any other. Matched on both teams and the week, since a
 * pairing can recur and a season runs several brackets at once.
 *
 * Null ONLY when the season has no bracket entry for the game at all; callers
 * fall back to `Matchup.kind` for those. A game that is found always gets a
 * chip, so "playoff"/"consolation" never leak to the UI raw.
 */
function bracketLabel(
  season: number,
  week: number,
  a: string,
  b: string,
): string | null {
  const s = getSeasons().find((x) => x.season === season);
  if (!s) return null;
  const groups: Array<[BracketMatch[], boolean]> = [
    [s.winnersBracket, true],
    [s.losersBracket, false],
    ...s.extraBrackets.map(
      (x) => [x.matches, false] as [BracketMatch[], boolean],
    ),
  ];
  for (const [matches, winners] of groups) {
    for (const m of matches) {
      if (m.week !== week || !m.team1 || !m.team2) continue;
      if (![m.team1, m.team2].every((t) => [a, b].includes(t))) continue;
      return placementLabel(m.placesFor, s.teams, winners);
    }
  }
  return null;
}

/**
 * The chip text for a matchup, or "" for a regular-season game.
 *
 * THE ONE PLACE that turns a meeting into a chip, so the head-to-head list, the
 * season page's week-by-week list and the record book cannot drift apart. The
 * `kind` fallback covers seasons with no bracket data, and normalises the raw
 * enum — "playoff" reached the UI lowercase and unpluralised.
 */
export function matchupChip(
  label: string | null,
  kind: Matchup["kind"],
): string {
  if (kind === "regular") return "";
  if (label) return label;
  return kind === "playoff" ? "Playoffs" : "Consolation";
}

/** The chips the record book shows. Consolation games are not records. */
export const RECORD_CHIPS: ReadonlySet<string> = new Set([
  "Championship",
  "Toilet bowl",
  "3rd place",
  "Playoffs",
]);

export { meetingId } from "./meeting.ts";

/**
 * Every recorded meeting between two owners, newest first.
 *
 * Pulls from BOTH eras. Sleeper weeks come from `matchups.json` with full
 * lineups; imported ESPN seasons have no weekly matchups at all, but their
 * playoff and ladder games were recovered with scores, so those meetings still
 * count. Reading only `matchups.json` under-reports the series — which is how
 * a page could show "2 meetings" beside a 1-3 record.
 *
 * Co-owned teams resolve through each season's owner set, so a game counts for
 * every owner on either side.
 */
const meetingsCache = new Map<string, Meeting[]>();

export function getMeetings(slugA: string, slugB: string): Meeting[] {
  const key = `${slugA}|${slugB}`;
  const hit = meetingsCache.get(key);
  if (hit) return hit;
  const computed = computeMeetings(slugA, slugB);
  meetingsCache.set(key, computed);
  return computed;
}

/**
 * The uncached body. Scans every matchup plus the brackets of seasons without
 * weekly data, so it is far too expensive to repeat — `getAllMeetings()` alone
 * asks for every owner PAIR, which is 120 calls in Den Ops.
 */
function computeMeetings(slugA: string, slugB: string): Meeting[] {
  const seasons = getSeasons();
  const out: Meeting[] = [];

  // season:primarySlug -> everyone credited on that team
  const teamOwners = new Map<string, string[]>();
  for (const s of seasons) {
    for (const row of s.standings)
      teamOwners.set(`${s.season}:${row.ownerSlug}`, row.ownerSlugs);
  }
  const owns = (season: number, primary: string, who: string) =>
    (teamOwners.get(`${season}:${primary}`) ?? [primary]).includes(who);

  for (const m of getMatchupHistory()) {
    for (const [x, y] of [
      [m.home, m.away],
      [m.away, m.home],
    ] as const) {
      if (
        !owns(m.season, x.ownerSlug, slugA) ||
        !owns(m.season, y.ownerSlug, slugB)
      )
        continue;
      out.push({
        id: meetingId(m.season, m.week, x.ownerSlug, y.ownerSlug),
        season: m.season,
        week: m.week,
        kind: m.kind,
        label: bracketLabel(m.season, m.week, x.ownerSlug, y.ownerSlug),
        a: {
          ownerSlug: x.ownerSlug,
          points: x.points,
          starters: x.starters,
          playerPoints: x.playerPoints,
          ...(x.didNotPlay?.length ? { didNotPlay: x.didNotPlay } : {}),
        },
        b: {
          ownerSlug: y.ownerSlug,
          points: y.points,
          starters: y.starters,
          playerPoints: y.playerPoints,
          ...(y.didNotPlay?.length ? { didNotPlay: y.didNotPlay } : {}),
        },
        hasLineups: true,
        // Oriented the same way round as `a`/`b`, which flip depending on which
        // owner the series is being read from.
        ...(m.weeks?.length
          ? {
              weeks: m.weeks.map((w) => {
                const [wa, wb] =
                  w.home.ownerSlug === x.ownerSlug
                    ? [w.home, w.away]
                    : [w.away, w.home];
                return {
                  week: w.week,
                  a: {
                    ownerSlug: wa.ownerSlug,
                    points: wa.points,
                    starters: wa.starters,
                    playerPoints: wa.playerPoints,
                    ...(wa.didNotPlay?.length ? { didNotPlay: wa.didNotPlay } : {}),
                  },
                  b: {
                    ownerSlug: wb.ownerSlug,
                    points: wb.points,
                    starters: wb.starters,
                    playerPoints: wb.playerPoints,
                    ...(wb.didNotPlay?.length ? { didNotPlay: wb.didNotPlay } : {}),
                  },
                };
              }),
            }
          : {}),
      });
      break;
    }
  }

  // Imported seasons whose weekly scoreboards are still lost: their brackets are
  // the only record of those games. A season that HAS weekly matchups already
  // emitted them above, and scraping its brackets too produces two Meetings with
  // the same id — which React surfaces as a duplicate-key warning on the
  // head-to-head series. Mirrors `seasonsWithWeeklyData()` in derive.
  const weeklySeasons = new Set(getMatchupHistory().map((m) => m.season));
  for (const s of seasons) {
    if (!s.imported || weeklySeasons.has(s.season)) continue;
    const brackets: Array<[BracketMatch[], Meeting["kind"]]> = [
      [s.winnersBracket, "playoff"],
      [s.losersBracket, "consolation"],
      ...s.extraBrackets.map(
        (b) => [b.matches, "consolation"] as [BracketMatch[], Meeting["kind"]],
      ),
    ];
    for (const [matches, kind] of brackets) {
      for (const bm of matches) {
        if (!bm.team1 || !bm.team2) continue;
        for (const [t1, t2] of [
          [bm.team1, bm.team2],
          [bm.team2, bm.team1],
        ] as const) {
          if (!owns(s.season, t1, slugA) || !owns(s.season, t2, slugB))
            continue;
          const p1 = bm.points[t1];
          const p2 = bm.points[t2];
          if (p1 == null || p2 == null) continue;
          out.push({
            id: meetingId(s.season, bm.week, t1, t2),
            season: s.season,
            week: bm.week,
            kind,
            label:
              bm.label ??
              placementLabel(bm.placesFor, s.teams, kind === "playoff"),
            a: { ownerSlug: t1, points: p1, starters: [], playerPoints: {} },
            b: { ownerSlug: t2, points: p2, starters: [], playerPoints: {} },
            hasLineups: false,
          });
          break;
        }
      }
    }
  }

  return uniqueById(out).sort(
    (x, y) => y.season - x.season || (y.week ?? 0) - (x.week ?? 0),
  );
}

/** One instance of a player being retained, taken from that season's draft. */
export interface KeepEvent {
  season: number;
  ownerSlug: string | null;
  round: number;
  pickNo: number;
  playerId: string;
}

/**
 * Every keeper ever declared, from the draft record.
 *
 * Sourced from `isKeeper` on draft picks rather than from contract state,
 * because a pick is a fact about what happened while a contract is a derived
 * assertion about what a player is worth. Only seasons with a Sleeper draft can
 * contribute — the imported ESPN seasons kept no draft data at all — so this
 * currently begins at 2025, the league's first keeper year.
 */
export function getKeepHistory(): KeepEvent[] {
  return getDrafts()
    .filter((p) => p.isKeeper)
    .map((p) => ({
      season: p.season,
      ownerSlug: p.ownerSlug,
      round: p.round,
      pickNo: p.pickNo,
      playerId: p.playerId,
    }))
    .sort(
      (a, b) => b.season - a.season || a.round - b.round || a.pickNo - b.pickNo,
    );
}

/** Keep events for one player, oldest first. */
export function getPlayerKeepHistory(playerId: string): KeepEvent[] {
  return getKeepHistory()
    .filter((k) => k.playerId === playerId)
    .sort((a, b) => a.season - b.season);
}

/**
 * Every meeting in league history, for static generation.
 *
 * Deduped by id: `getMeetings` is written from one owner's perspective, so
 * calling it for both sides of a pair would yield the same game twice.
 */
/** Deduped by id — two sources can describe the same game, and callers key on it. */
function uniqueById(list: Meeting[]): Meeting[] {
  const seen = new Map<string, Meeting>();
  for (const m of list) if (!seen.has(m.id)) seen.set(m.id, m);
  return [...seen.values()];
}

export const getAllMeetings = once((): Meeting[] => {
  const seen = new Map<string, Meeting>();
  const slugs = getOwners().map((o) => o.slug);
  for (let i = 0; i < slugs.length; i++) {
    for (let j = i + 1; j < slugs.length; j++) {
      for (const m of getMeetings(slugs[i], slugs[j])) {
        if (!seen.has(m.id)) seen.set(m.id, m);
      }
    }
  }
  return [...seen.values()];
});

export interface AtTheTimeFlag {
  kind:
    | "weekly-high"
    | "weekly-low"
    | "blowout"
    | "narrowest"
    | "player-week"
    | "combined-high"
    | "combined-low";
  label: string;
  value: number;
  ownerSlug: string;
  /** Set for whole-game marks, where one name is only half the fact. */
  opponentSlug?: string;
  playerId?: string;
  /** Whether the mark still stands today. */
  stillStands: boolean;
}

/**
 * Records a game set the moment it was played, keyed by meeting id.
 *
 * Only #1 marks — the best or worst the league had seen at that point.
 */
export const getAtTheTime = (): Record<string, AtTheTimeFlag[]> =>
  load("derived/at-the-time.json", {});

// ---------------------------------------------------------------------------
// Record-book flags
// ---------------------------------------------------------------------------

export interface RecordFlag {
  /** Which record-book list this is, so a chip can link to it. */
  list: RecordList;
  /**
   * Short chip text, e.g. "#3 highest score".
   *
   * Says "score", never "weekly high/low" — `features.weeklyLowPunishment` uses
   * "weekly low" for the ONE team that scored lowest in a given week, which is a
   * different idea from an all-time ranking. Sharing the wording made a record
   * badge look like a punishment marker.
   */
  short: string;
  /** Full sentence for a tooltip. */
  full: string;
  rank: number;
  tone: "good" | "bad";
  ownerSlug: string | null;
  /** Set for whole-game records, where naming one side is only half the fact. */
  opponentSlug?: string | null;
  playerId?: string;
}

const ordinalOf = (n: number) => {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
};

/**
 * Which record-book lists a given matchup appears in.
 *
 * Ranks come from the same arrays the record book renders, so a chip here and a
 * row there can never disagree — recomputing thresholds separately would let
 * them drift the moment the list length or tie-breaking changed.
 */
/**
 * How deep the record book goes on screen.
 *
 * The derived lists hold more than this (headroom for a future deeper view), so
 * this is the number that must gate badges: a "#22 lowest scoring matchup" badge
 * points at a rank the records page will not show, which reads as a bug because
 * it is one. Keep the records page and the badges reading this same constant so
 * they cannot drift apart.
 */
export const RECORD_BOOK_DEPTH = 20;

export function getRecordFlags(
  season: number,
  week: number | null,
  slugs: string[],
): RecordFlag[] {
  if (week == null) return [];
  const r = getRecords();
  const out: RecordFlag[] = [];
  const hit = (s: { season: number; week: number; ownerSlug: string }) =>
    s.season === season && s.week === week && slugs.includes(s.ownerSlug);

  r.weeklyHigh.forEach((s, i) => {
    if (hit(s)) {
      out.push({
        short: `#${i + 1} highest score`,
        list: "high",
        full: `${ordinalOf(i + 1)}-highest single-week score in league history`,
        rank: i + 1,
        tone: "good",
        ownerSlug: s.ownerSlug,
      });
    }
  });
  r.weeklyLow.forEach((s, i) => {
    if (hit(s)) {
      out.push({
        short: `#${i + 1} lowest score`,
        list: "low",
        full: `${ordinalOf(i + 1)}-lowest single-week score in league history`,
        rank: i + 1,
        tone: "bad",
        ownerSlug: s.ownerSlug,
      });
    }
  });
  r.biggestBlowout.forEach((s, i) => {
    if (hit(s)) {
      out.push({
        short: `#${i + 1} blowout`,
        list: "blowout",
        full: `${ordinalOf(i + 1)}-biggest margin of victory in league history`,
        rank: i + 1,
        tone: "good",
        ownerSlug: s.ownerSlug,
        opponentSlug: s.opponentSlug,
      });
    }
  });
  r.narrowestWin.forEach((s, i) => {
    if (hit(s)) {
      out.push({
        short: `#${i + 1} closest win`,
        list: "narrow",
        full: `${ordinalOf(i + 1)}-narrowest margin of victory in league history`,
        rank: i + 1,
        tone: "good",
        ownerSlug: s.ownerSlug,
      });
    }
  });
  // Combined lists rank the GAME, so a hit on either participant is a hit.
  r.highestCombined.forEach((s, i) => {
    if (hit(s)) {
      out.push({
        short: `#${i + 1} highest scoring matchup`,
        list: "combinedHigh",
        full: `${ordinalOf(i + 1)}-highest combined score of any matchup in league history`,
        rank: i + 1,
        tone: "good",
        ownerSlug: s.ownerSlug,
        opponentSlug: s.opponentSlug,
      });
    }
  });
  r.lowestCombined.forEach((s, i) => {
    if (hit(s)) {
      out.push({
        short: `#${i + 1} lowest scoring matchup`,
        list: "combinedLow",
        full: `${ordinalOf(i + 1)}-lowest combined score of any matchup in league history`,
        rank: i + 1,
        tone: "bad",
        ownerSlug: s.ownerSlug,
        opponentSlug: s.opponentSlug,
      });
    }
  });

  r.playerHigh.forEach((s, i) => {
    if (hit(s)) {
      out.push({
        short: `#${i + 1} player week`,
        list: "playerWeek",
        full: `${ordinalOf(i + 1)}-best single week by a started player in league history`,
        rank: i + 1,
        tone: "good",
        ownerSlug: s.ownerSlug,
        playerId: s.playerId,
      });
    }
  });

  // Only ranks the record book actually shows.
  return out
    .filter((f) => f.rank <= RECORD_BOOK_DEPTH)
    .sort((a, b) => a.rank - b.rank);
}

/**
 * Cut-offs a finished game has to beat to enter each record book.
 *
 * Shipped to the client so a card can mark a record the moment a week is scored,
 * without refetching history — the record arrays are build-time data.
 *
 * DEPTH IS THE CALLER'S CHOICE, because the two surfaces want different ones.
 * A CARD marks a top-five result only — chips are worth reading on the home
 * strip precisely because most weeks no card has one, and twenty-five would put
 * one on nearly every card. A matchup PAGE has room, and its archived
 * counterpart already shows whatever rank the record book holds — up to #25, and
 * #20 has really been rendered — so the live page passes no cap and the two
 * agree. Same game, same chips, whether or not the week has been archived yet.
 *
 * The shipped array stays small either way: six lists of at most 25 numbers.
 */
export function getRecordThresholds(depth?: number): RecordThresholds {
  const r = getRecords();
  const cap = <T>(xs: T[]) => (depth == null ? xs : xs.slice(0, depth));
  return {
    high: cap(r.weeklyHigh).map((s) => s.points),
    low: cap(r.weeklyLow).map((s) => s.points),
    blowout: cap(r.biggestBlowout).map((s) => s.margin),
    narrow: cap(r.narrowestWin).map((s) => s.margin),
    combinedHigh: cap(r.highestCombined).map((s) => s.total),
    combinedLow: cap(r.lowestCombined).map((s) => s.total),
    playerWeek: cap(r.playerHigh).map((s) => s.points),
  };
}

/**
 * Everything the live scoreboard strip needs from the BUILD, for a page that
 * shows it outside the home page — see `LiveScoreStrip`.
 *
 * ONE ASSEMBLY, not a copy per page. The strip is one component precisely so
 * every rule about what a card may claim lives in one place, and its inputs
 * drifting apart between pages would undo that: a card that badges a record on
 * one page and not on another is the same bug as two renderers.
 *
 * Head-to-head is ACTIVE OWNERS ONLY and archived ids THIS SEASON ONLY, the
 * home page's reasons: a departed owner cannot be in this week's fixtures, and
 * earlier seasons are covered by `archivedThrough`.
 */
export async function getScoreStrip() {
  const live = await getLiveSeason();
  const owners = getOwnerMap();
  const finalized = getSeasons()
    .filter((s) => s.finalized)
    .sort((a, b) => b.season - a.season);
  const lastSeason = finalized[0];
  const currentSeason = live?.season ?? (lastSeason ? lastSeason.season + 1 : 0);
  const active = (slug: string) => owners.get(slug)?.active ?? false;
  return {
    initial: live,
    refBySeason: getLeagueRefs(),
    ownerNames: Object.fromEntries([...owners.values()].map((o) => [o.slug, o.name])),
    userIdToSlug: getUserIdToSlug(),
    teamByPlayer: getPlayerTeams(),
    thresholds: getRecordThresholds(MARK_DEPTH),
    h2h: Object.fromEntries(
      getOwnerRecords()
        .filter((r) => active(r.ownerSlug))
        .map((r) => [
          r.ownerSlug,
          Object.fromEntries(
            Object.entries(r.vs)
              .filter(([opp]) => active(opp))
              .map(([opp, v]) => [opp, { wins: v.wins, losses: v.losses, ties: v.ties }]),
          ),
        ]),
    ),
    archivedThrough: lastSeason?.season ?? 0,
    archivedIds: getAllMeetings()
      .filter((m) => m.season === currentSeason)
      .map((m) => m.id),
    upcomingIds: (await getLiveSchedule()).map((g) => g.id),
    weeklyLowPunishment: features().weeklyLowPunishment,
    // From the last FINISHED season; neither provider publishes it mid-season
    // in a shape worth trusting.
    regularSeasonWeeks: lastSeason?.regularSeasonWeeks ?? 14,
  };
}
