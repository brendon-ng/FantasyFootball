/**
 * The season-odds simulation with no React in it — the half of `useSeasonOdds`
 * that turns fetched inputs into odds, shared with the odds recorder
 * (`scripts/odds.ts`) so a point on the history chart is the number the
 * standings showed at that moment.
 *
 * Pure and dependency-free, like `trade-sim.ts`: it ships to the browser and
 * runs under plain `node`. Every function is a step the hook memoises
 * separately — the lineups are the expensive part and change only when the
 * projections do, while the live week's distributions change every minute of a
 * Sunday — so the split is along the hook's own memo lines, not an arbitrary
 * one.
 */

import type { SeasonFormat } from "./data.ts";
import type { LiveTotals } from "./live/live-totals.ts";
import { lineupPositions, startingSlots, type Lineup } from "./lineup.ts";
import {
  claimOrder,
  pregameSd,
  simulate,
  weekLineups,
  type Odds,
  type ScoreDist,
  type TeamState,
} from "./trade-sim.ts";
import type { LiveSeason, LiveTeam } from "./types.ts";
import { distribution } from "./win-probability.ts";

/** Simulated seasons. Same as the analyzer, so the two pages agree exactly. */
export const SEASON_ODDS_SIMS = 20000;
/** Fixed, so a reload and a screenshot show the same numbers. Same as the analyzer. */
export const SEASON_ODDS_SEED = 20261019;

/** The provider's season board: week -> games, in roster ids. */
export type SeasonGames = Record<
  number,
  ReadonlyArray<{ sides: ReadonlyArray<{ rosterId: number; points: number }> }>
>;

/** week -> roster id -> that team's best lineup. */
export type Lineups = Map<number, Map<number, Lineup>>;

const range = (from: number, to: number): number[] =>
  from > to ? [] : Array.from({ length: to - from + 1 }, (_, i) => from + i);

export interface OddsClock {
  /** The week under way with points on the board, or null. */
  liveWeek: number | null;
  /** The first week nobody has started playing. */
  firstOpen: number;
  /** Every week from `firstOpen` to the final, playoffs included. */
  openWeeks: number[];
  /** The weeks that need projections: the live week, then the open ones. */
  projWeeks: number[];
  /** There is a week left to play out, and a season to play it in. */
  available: boolean;
}

/**
 * Where in the season the simulation starts. A week with points on the board
 * is live and enters at its live distributions; everything after it is open.
 */
export function oddsClock(season: LiveSeason | null, format: SeasonFormat): OddsClock {
  const scored = season?.lastScoredLeg ?? 0;
  const underway =
    !!season && season.week > scored && season.matchups.some((m) => m.a.points > 0 || m.b.points > 0);
  const liveWeek = underway && season ? season.week : null;
  const firstOpen = Math.max(scored + 1, liveWeek ? liveWeek + 1 : 1);
  const openWeeks = range(firstOpen, format.finalWeek);
  return {
    liveWeek,
    firstOpen,
    openWeeks,
    projWeeks: liveWeek ? [liveWeek, ...openWeeks] : openWeeks,
    available: !!season && !season.unavailable && firstOpen <= format.finalWeek,
  };
}

/**
 * How far through the season to fetch the scoreboard: the regular season, plus
 * every playoff week already scored. It moves when a playoff week closes, so a
 * caller keying a cache on it refetches then rather than reusing a board from
 * before the week was over.
 */
export const gamesThroughWeek = (season: LiveSeason | null, format: SeasonFormat): number =>
  Math.max(format.regularSeasonWeeks, Math.min(season?.lastScoredLeg ?? 0, format.finalWeek));

/**
 * The finished playoff weeks at their final scores, no spread. Null when one of
 * them is missing from the scoreboard: the simulation would replay it as a 0-0
 * tie and send the wrong teams through, so no odds is the honest answer.
 *
 * Masterbatters' 2026 week 15 is why. Josh beat Joe 133.70 to 107.38 in the
 * toilet bowl, and the moment the week was scored the odds had Josh finishing
 * last 36% of the time and Joe never.
 */
export function finishedPlayoffWeeks(
  games: SeasonGames,
  season: LiveSeason,
  format: SeasonFormat,
): Map<number, Map<number, ScoreDist>> | null {
  const out = new Map<number, Map<number, ScoreDist>>();
  for (const w of range(format.playoffWeekStart, gamesThroughWeek(season, format))) {
    const list = games[w];
    if (!list?.length) return null;
    out.set(w, new Map(list.flatMap((g) => g.sides.map((x) => [x.rosterId, { mean: x.points, sd: 0 }] as const))));
  }
  return out;
}

export const teamStatesOf = (teams: readonly LiveTeam[]): TeamState[] =>
  teams.map((t) => ({
    rosterId: t.rosterId,
    players: t.players,
    wins: t.wins,
    losses: t.losses,
    ties: t.ties,
    pointsFor: t.pointsFor,
  }));

/** Free agents: everyone in the pool nobody rosters. */
export function freeAgentsOf(
  source: Record<string, unknown> | null | undefined,
  teams: readonly LiveTeam[],
): string[] {
  if (!source) return [];
  const rostered = new Set(teams.flatMap((t) => t.players));
  return Object.keys(source).filter((id) => !rostered.has(id));
}

/** Position and lineup eligibility, in the order the hook resolves them. */
export interface PlayerLookup {
  positionOf: (id: string) => string | null;
  positionsOf: (id: string) => string[];
}

export function playerLookup(
  espnPlayers: Record<string, { position: string | null; fantasyPositions?: readonly string[] | null }> | undefined,
  pool: Record<string, { position: string | null; fantasyPositions: readonly string[] }> | null | undefined,
  baked: Record<string, { position: string | null }>,
): PlayerLookup {
  const positionOf = (id: string) =>
    espnPlayers?.[id]?.position ?? pool?.[id]?.position ?? baked[id]?.position ?? null;
  return {
    positionOf,
    positionsOf: (id: string) =>
      lineupPositions(positionOf(id), espnPlayers?.[id]?.fantasyPositions ?? pool?.[id]?.fantasyPositions),
  };
}

/** Every team's best lineup every remaining week. Everyone may stream, the analyzer's default. */
export function oddsLineups(input: {
  projWeeks: readonly number[];
  projected: Record<number, Record<string, number>>;
  teamStates: readonly TeamState[];
  rosterPositions: readonly string[];
  positionsOf: (id: string) => string[];
  freeAgents: readonly string[];
}): Lineups {
  const slots = startingSlots(input.rosterPositions);
  const order = claimOrder(input.teamStates);
  const rosters = new Map<number, readonly string[]>(input.teamStates.map((t) => [t.rosterId, t.players]));
  const out: Lineups = new Map();
  for (const w of input.projWeeks) {
    const points = input.projected[w];
    if (!points) continue;
    out.set(w, weekLineups({ week: w, points }, rosters, order, slots, input.positionsOf, input.freeAgents, null));
  }
  return out;
}

/** Regular-season fixtures, roster id pairs by week, from the provider's season board. */
export function oddsFixtures(
  games: Record<number, ReadonlyArray<{ sides: ReadonlyArray<{ rosterId: number }> }>>,
): Map<number, Array<readonly [number, number]>> {
  const out = new Map<number, Array<readonly [number, number]>>();
  for (const [w, list] of Object.entries(games)) {
    out.set(
      Number(w),
      list
        .filter((g) => g.sides.length === 2)
        .map((g) => [g.sides[0].rosterId, g.sides[1].rosterId] as const),
    );
  }
  return out;
}

/**
 * A week already under way, at each team's live distribution — score so far
 * plus what is left — shared by every scenario, because nothing a manager does
 * now can reach a week whose lineups are locked and half played.
 */
export function liveWeekFixed(input: {
  season: LiveSeason;
  teams: readonly LiveTeam[];
  liveTotals: LiveTotals["byTeam"] | null;
  before: Lineups | null;
  week: number;
}): { pairs: Array<readonly [number, number]>; fixed: Map<number, ScoreDist> } {
  const slugToRoster = new Map(input.teams.map((t) => [t.ownerSlug, t.rosterId]));
  const fixed = new Map<number, ScoreDist>();
  const pairs: Array<readonly [number, number]> = [];
  for (const m of input.season.matchups) {
    const ra = slugToRoster.get(m.a.ownerSlug);
    const rb = slugToRoster.get(m.b.ownerSlug);
    if (ra == null || rb == null) continue;
    pairs.push([ra, rb]);
    for (const [side, r] of [
      [m.a, ra],
      [m.b, rb],
    ] as const) {
      const live = input.liveTotals?.get(side.ownerSlug);
      const projectedTotal = live?.projected;
      if (live?.done) {
        /**
         * EVERY STARTER HAS FINISHED: the score is a fact, not a forecast.
         * `distribution` floors its variance at 0.1 (inherited from Sleeper),
         * which leaves a finished team about a third of a point of spread —
         * enough to turn a 0.12-point win into a coin flip. apartment-401's
         * 2026 week 14 did exactly that: Diana beat Jay 105.98 to 105.86 with
         * both teams done, and her clinched playoff spot read 64%.
         */
        fixed.set(r, { mean: side.points, sd: 0 });
      } else if (projectedTotal != null) {
        const d = distribution(side.points, projectedTotal);
        fixed.set(r, { mean: d.mean, sd: Math.sqrt(d.variance) });
      } else {
        // No live projection: fall back to the pregame optimum.
        const mean = input.before?.get(input.week)?.get(r)?.total ?? 0;
        fixed.set(r, { mean, sd: pregameSd(mean) });
      }
    }
  }
  return { pairs, fixed };
}

/**
 * The odds, keyed by roster id. Plays out the playoffs too: the title and
 * last-place races are the whole point of weeks 15–17. Through `playoffFixed`, a
 * finished playoff week counts at its real scores and one under way at its live
 * distributions.
 */
export function seasonOdds(input: {
  season: LiveSeason;
  teams: readonly LiveTeam[];
  teamStates: readonly TeamState[];
  clock: OddsClock;
  format: SeasonFormat;
  before: Lineups;
  games: SeasonGames;
  liveTotals: LiveTotals["byTeam"] | null;
  espn: boolean;
}): Map<number, Odds> | null {
  const { season, teams, clock, format, before, games } = input;
  if (!clock.available || teams.length === 0) return null;
  const playoffFixed = finishedPlayoffWeeks(games, season, format);
  if (!playoffFixed) return null;
  const fixtures = oddsFixtures(games);
  const totals = (L: Lineups) =>
    new Map([...L].map(([w, m]) => [w, new Map([...m].map(([r, l]) => [r, l.total]))]));
  const fixedFor = (week: number) =>
    liveWeekFixed({ season, teams, liveTotals: input.liveTotals, before, week });

  const regular: Array<{
    week: number;
    games: Array<readonly [number, number]>;
    fixed?: Map<number, ScoreDist>;
  }> = [];
  // A live REGULAR-season week counts at its live odds, like the analyzer.
  const { liveWeek } = clock;
  if (liveWeek && liveWeek <= format.regularSeasonWeeks) {
    const { pairs, fixed } = fixedFor(liveWeek);
    regular.push({ week: liveWeek, games: pairs, fixed });
  }
  for (const w of clock.openWeeks) {
    if (w > format.regularSeasonWeeks) break;
    regular.push({ week: w, games: fixtures.get(w) ?? [] });
  }
  // A live PLAYOFF week counts at its live odds too, through `playoffFixed`
  // — the regular `fixed` cannot reach a week that is not a regular week.
  if (liveWeek && liveWeek >= format.playoffWeekStart) playoffFixed.set(liveWeek, fixedFor(liveWeek).fixed);
  return (
    simulate({
      teams: input.teamStates,
      regular,
      playoffWeeks: range(format.playoffWeekStart, format.finalWeek),
      playoffFixed,
      means: [totals(before)],
      playoffTeams: format.playoffTeams,
      playoffRounds: format.playoffRounds,
      toilet: input.espn ? "ladder" : "bracket",
      sims: SEASON_ODDS_SIMS,
      seed: SEASON_ODDS_SEED,
    })[0] ?? null
  );
}

/**
 * Every team's score distribution for the week the clinching scenarios are
 * about — the first not fully scored — so their percentages use exactly the
 * numbers the season odds do. Under way, that is each team's live distribution
 * (`liveWeekFixed`); before kickoff, its best lineup's total at the pregame
 * spread. Null until whichever of those it needs has loaded.
 */
export function clinchWeekDists(input: {
  season: LiveSeason;
  teams: readonly LiveTeam[];
  clock: OddsClock;
  before: Lineups | null;
  liveTotals: LiveTotals["byTeam"] | null;
}): Map<number, ScoreDist> | null {
  const week = (input.season.lastScoredLeg ?? 0) + 1;
  if (input.clock.liveWeek === week) {
    if (!input.liveTotals) return null;
    return liveWeekFixed({ ...input, week }).fixed;
  }
  const lineups = input.before?.get(week);
  if (!lineups) return null;
  return new Map([...lineups].map(([r, l]) => [r, { mean: l.total, sd: pregameSd(l.total) }]));
}
