"use client";

import { useMemo } from "react";

import type { BakedPlayer } from "@/components/trade-analyzer";
import type { SeasonFormat } from "@/lib/data";
import type { LeagueRef } from "@/lib/league-ref";
import {
  useEspnTradePool,
  useLiveTotalsByTeam,
  usePlayerPool,
  useSeasonGames,
  useWeekProjections,
} from "@/lib/live";
import { sanitizeProjections } from "@/lib/projection-sanity";
import {
  freeAgentsOf,
  oddsClock,
  oddsFixtures,
  oddsLineups,
  playerLookup,
  seasonOdds,
  teamStatesOf,
  clinchWeekDists,
} from "@/lib/season-odds-core";
import type { Odds, ScoreDist } from "@/lib/trade-sim";
import type { LiveWeekGame } from "@/lib/live/types";
import type { LiveSeason, LiveTeam } from "@/lib/types";

/**
 * The season-odds simulation for the home page — the analyzer's numbers with
 * no trade applied, baked into the live standings rows instead of a panel of
 * their own.
 *
 * THE SAME NUMBERS AS THE ANALYZER'S: the same simulation, the same seed, the
 * same inputs, with no trade applied. The analyzer's "before" scenario is
 * these odds; its "after" is what a trade would do to them.
 *
 * THE SAME PIPELINE TOO, minus the trade: the clock, the live rosters and
 * projections, the best lineup every remaining week, the fixtures, the
 * simulation. What it does NOT carry over is the trade machinery — no lock
 * screen, no finder, no free-agent setting (everyone may stream, the
 * analyzer's default), and no projection overrides. Overrides are a reader's
 * belief about a player, and odds baked into the standings with no way to see
 * or change them should not silently vary by browser: these read the published
 * projections.
 *
 * ONE `useLiveSeason` SERVES THE WHOLE PAGE, so this takes the live season
 * SeasonPanels already resolved rather than fetching its own. Null input
 * outside a live season — the inner hooks idle and it returns no odds.
 *
 * GATED TWICE. The server only builds the inputs while a season is live, and
 * the columns go away once the final week is scored — `firstOpen` past the
 * final week means there is nothing left to play out. Unlike the analyzer,
 * which stops modelling once the regular season ends, this plays out the
 * playoffs too: the standings are final by then, and the title and last-place
 * races are the whole point of weeks 15–17. A playoff week already under way
 * counts at its live distributions, through `playoffFixed` on the simulation.
 *
 * THE MATHS LIVES IN `lib/season-odds-core.ts`, and this is only the fetching.
 * The odds recorder (`scripts/odds.ts`) runs the same core in Node, so a point
 * on the odds-history chart is the number these columns showed at that moment.
 */

/** The shape every league here plays — 14 regular weeks, 6 playoff teams, weeks 15–17. For the null input. */
const DEFAULT_FORMAT: SeasonFormat = {
  regularSeasonWeeks: 14,
  playoffWeekStart: 15,
  finalWeek: 17,
  playoffTeams: 6,
  playoffRounds: 3,
};
/** Stable identities for the null input, so the defaults below do not change on every render and invalidate the memos. */
const NO_REFS: Record<string, LeagueRef> = {};
const NO_ROSTER_POSITIONS: string[] = [];
const NO_BAKED: Record<string, BakedPlayer> = {};

/**
 * The odds for the live standings rows: the first (only) simulated scenario,
 * keyed by roster id — null while it loads — and whether there is anything
 * left to play out. Also hands back the fixtures it fetched: Sleeper has no
 * bulk scoreboard, so a second caller would cost another request per week. The columns go away with `available`, not with the odds:
 * a finished season has no odds, not loading ones.
 */
export function useSeasonOdds(input: {
  live: LiveSeason | null;
  refBySeason: Record<string, LeagueRef>;
  format: SeasonFormat;
  rosterPositions: string[];
  baked: Record<string, BakedPlayer>;
} | null): {
  odds: Map<number, Odds> | null;
  available: boolean;
  /** The season's fixtures, week -> games, shared so the clinching scenarios need not fetch them again. */
  games: Record<number, LiveWeekGame[]>;
  /** Each team's score distribution for the clinching week; see `clinchWeekDists`. */
  weekDists: Map<number, ScoreDist> | null;
} {
  const live = input?.live ?? null;
  const refBySeason = input?.refBySeason ?? NO_REFS;
  const format = input?.format ?? DEFAULT_FORMAT;
  const rosterPositions = input?.rosterPositions ?? NO_ROSTER_POSITIONS;
  const baked = input?.baked ?? NO_BAKED;
  const season = live;
  const ref = season ? (refBySeason[String(season.season)] ?? null) : null;

  // ---------------------------------------------------------------- the clock
  // Memoised on the numbers it is built from, so a fresh season object with
  // the same clock does not re-run the lineups downstream.
  const scored = season?.lastScoredLeg ?? 0;
  const underway =
    !!season && season.week > scored && season.matchups.some((m) => m.a.points > 0 || m.b.points > 0);
  const clockKey = `${scored}:${underway ? season?.week : 0}:${!!season && !season.unavailable}:${format.finalWeek}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const clock = useMemo(() => oddsClock(season, format), [clockKey]);
  const { firstOpen, projWeeks } = clock;

  const espn = ref?.provider === "espn";
  const espnPool = useEspnTradePool(espn ? ref : null, projWeeks);
  const teams: LiveTeam[] = useMemo(
    () =>
      espn
        ? (season?.teams.map((t) => ({ ...t, players: espnPool.pool?.rosters[t.rosterId] ?? [] })) ?? [])
        : (season?.teams ?? []),
    [espn, season, espnPool.pool],
  );

  // ----------------------------------------------------------------- the data
  const games = useSeasonGames(ref, format.regularSeasonWeeks);
  const sleeperProj = useWeekProjections(espn ? null : ref, projWeeks);
  const proj = espn ? { ready: espnPool.ready, byWeek: espnPool.pool?.byWeek ?? {} } : sleeperProj;
  const pool = usePlayerPool(season?.season ?? 0, Math.min(firstOpen, format.finalWeek));
  const liveTotals = useLiveTotalsByTeam(live, ref);
  const gamesReady = Object.keys(games).length > 0;
  const ready = espn ? espnPool.ready : proj.ready && pool.ready;
  const espnPlayers = espnPool.pool?.players;

  const lookup = useMemo(() => playerLookup(espnPlayers, pool.pool, baked), [espnPlayers, pool.pool, baked]);
  // Published projections only — no overrides; see the file docstring.
  const projected = useMemo(
    () => sanitizeProjections(proj.byWeek, lookup.positionOf).byWeek,
    [proj.byWeek, lookup],
  );
  const teamStates = useMemo(() => teamStatesOf(teams), [teams]);
  const freeAgents = useMemo(
    () => freeAgentsOf(espn ? espnPlayers : pool.pool, teams),
    [espn, espnPlayers, pool.pool, teams],
  );
  const before = useMemo(
    () =>
      ready
        ? oddsLineups({ projWeeks, projected, teamStates, rosterPositions, positionsOf: lookup.positionsOf, freeAgents })
        : null,
    [ready, projWeeks, projected, teamStates, rosterPositions, lookup, freeAgents],
  );
  const fixtures = useMemo(() => oddsFixtures(games), [games]);

  // ------------------------------------------------------------- the seasons
  const odds = useMemo(
    () =>
      before && gamesReady && season
        ? seasonOdds({ season, teams, teamStates, clock, format, before, fixtures, liveTotals, espn })
        : null,
    [before, gamesReady, season, teams, teamStates, clock, format, fixtures, liveTotals, espn],
  );

  // The clinching scenarios' percentages read the same distributions.
  const weekDists = useMemo(
    () => (season ? clinchWeekDists({ season, teams, clock, before, liveTotals }) : null),
    [season, teams, clock, before, liveTotals],
  );

  return { odds, available: clock.available, games, weekDists };
}
