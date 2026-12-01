"use client";

import { useCallback, useMemo } from "react";

import { LeagueOdds, teamLabel, type BakedPlayer, type OwnerLabel } from "@/components/trade-analyzer";
import type { SeasonFormat } from "@/lib/data";
import type { LeagueRef } from "@/lib/league-ref";
import { lineupPositions, startingSlots, type Lineup } from "@/lib/lineup";
import {
  useEspnTradePool,
  useLiveProjections,
  usePlayerPool,
  useSeasonGames,
  useWeekProjections,
} from "@/lib/live";
import { sanitizeProjections } from "@/lib/projection-sanity";
import {
  claimOrder,
  pregameSd,
  simulate,
  weekLineups,
  type Odds,
  type ScoreDist,
  type TeamState,
} from "@/lib/trade-sim";
import type { LiveSeason, LiveTeam } from "@/lib/types";
import { distribution } from "@/lib/win-probability";

/**
 * The Whole league odds table, on the home page, for the season being played —
 * not in the context of a trade, just where everyone stands today.
 *
 * THE SAME TABLE AS THE ANALYZER'S, and the same numbers: the same simulation,
 * the same seed, the same inputs, with no trade applied. The analyzer's "before"
 * scenario is this table; its "after" is what a trade would do to it.
 *
 * THE SAME PIPELINE TOO, minus the trade: the clock, the live rosters and
 * projections, the best lineup every remaining week, the fixtures, the
 * simulation. What it does NOT carry over is the trade machinery — no lock
 * screen, no finder, no free-agent setting (everyone may stream, the
 * analyzer's default), and no projection overrides. Overrides are a reader's
 * belief about a player, and a table with no way to see or change them should
 * not silently vary by browser: this one reads the published projections.
 *
 * ONE `useLiveSeason` SERVES THE WHOLE PAGE, so this takes the live season
 * SeasonPanels already resolved rather than fetching its own.
 *
 * GATED TWICE. The server only renders it while a season is live, and it
 * renders nothing itself once the final week is scored — `firstOpen` past the
 * final week means there is nothing left to play out. Unlike the analyzer,
 * which stops modelling once the regular season ends, this plays out the
 * playoffs too: the standings are final by then, and the title and last-place
 * races are the whole point of weeks 15–17. A playoff week already under way
 * counts at its live distributions, through `playoffFixed` on the simulation.
 */

/** Simulated seasons. Same as the analyzer, so the two pages agree exactly. */
const SIMS = 20000;
/** Fixed, so a reload and a screenshot show the same numbers. Same as the analyzer. */
const SEED = 20261019;

const range = (from: number, to: number): number[] =>
  from > to ? [] : Array.from({ length: to - from + 1 }, (_, i) => from + i);

type Lineups = Map<number, Map<number, Lineup>>;

export function SeasonOdds({
  live,
  refBySeason,
  owners,
  format,
  rosterPositions,
  baked,
}: {
  live: LiveSeason | null;
  refBySeason: Record<string, LeagueRef>;
  owners: Record<string, OwnerLabel>;
  format: SeasonFormat;
  rosterPositions: string[];
  baked: Record<string, BakedPlayer>;
}) {
  const season = live;
  const ref = season ? (refBySeason[String(season.season)] ?? null) : null;

  // ---------------------------------------------------------------- the clock
  const scored = season?.lastScoredLeg ?? 0;
  const underway =
    !!season && season.week > scored && season.matchups.some((m) => m.a.points > 0 || m.b.points > 0);
  const liveWeek = underway && season ? season.week : null;
  const firstOpen = Math.max(scored + 1, liveWeek ? liveWeek + 1 : 1);
  const openWeeks = useMemo(() => range(firstOpen, format.finalWeek), [firstOpen, format.finalWeek]);
  const projWeeks = useMemo(
    () => (liveWeek ? [liveWeek, ...openWeeks] : openWeeks),
    [liveWeek, openWeeks],
  );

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
  const liveTotals = useLiveProjections(live, ref);
  const gamesReady = Object.keys(games).length > 0;
  const ready = espn ? espnPool.ready : proj.ready && pool.ready;
  const espnPlayers = espnPool.pool?.players;

  const positionOf = useCallback(
    (id: string) => espnPlayers?.[id]?.position ?? pool.pool?.[id]?.position ?? baked[id]?.position ?? null,
    [espnPlayers, pool.pool, baked],
  );
  const sanitized = useMemo(() => sanitizeProjections(proj.byWeek, positionOf), [proj.byWeek, positionOf]);
  // Published projections only — no overrides; see the file docstring.
  const projected = sanitized.byWeek;
  const positionsOf = useCallback(
    (id: string) =>
      lineupPositions(positionOf(id), espnPlayers?.[id]?.fantasyPositions ?? pool.pool?.[id]?.fantasyPositions),
    [positionOf, espnPlayers, pool.pool],
  );

  const teamStates: TeamState[] = useMemo(
    () =>
      teams.map((t) => ({
        rosterId: t.rosterId,
        players: t.players,
        wins: t.wins,
        losses: t.losses,
        ties: t.ties,
        pointsFor: t.pointsFor,
      })),
    [teams],
  );
  const slots = useMemo(() => startingSlots(rosterPositions), [rosterPositions]);
  const order = useMemo(() => claimOrder(teamStates), [teamStates]);
  const freeAgents = useMemo(() => {
    const source = espn ? espnPlayers : pool.pool;
    if (!source) return [];
    const rostered = new Set(teams.flatMap((t) => t.players));
    return Object.keys(source).filter((id) => !rostered.has(id));
  }, [espn, espnPlayers, pool.pool, teams]);

  const lineupsFor = useCallback(
    (rosters: ReadonlyMap<number, readonly string[]>): Lineups => {
      const out: Lineups = new Map();
      for (const w of projWeeks) {
        const points = projected[w];
        if (!points) continue;
        // Everyone may stream, the analyzer's default — `who` null.
        out.set(w, weekLineups({ week: w, points }, rosters, order, slots, positionsOf, freeAgents, null));
      }
      return out;
    },
    [projWeeks, projected, order, slots, positionsOf, freeAgents],
  );
  const rosters = useMemo(
    () => new Map<number, readonly string[]>(teamStates.map((t) => [t.rosterId, t.players])),
    [teamStates],
  );
  const before = useMemo(() => (ready ? lineupsFor(rosters) : null), [ready, lineupsFor, rosters]);

  // Regular-season fixtures, roster id pairs by week.
  const fixtures = useMemo(() => {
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
  }, [games]);

  /**
   * A week already under way, at each team's live distribution — score so far
   * plus what is left — shared by every scenario, because nothing a manager
   * does now can reach a week whose lineups are locked and half played.
   */
  const fixedForWeek = useCallback(
    (week: number): { pairs: Array<readonly [number, number]>; fixed: Map<number, ScoreDist> } => {
      const slugToRoster = new Map(teams.map((t) => [t.ownerSlug, t.rosterId]));
      const fixed = new Map<number, ScoreDist>();
      const pairs: Array<readonly [number, number]> = [];
      for (const m of season?.matchups ?? []) {
        const ra = slugToRoster.get(m.a.ownerSlug);
        const rb = slugToRoster.get(m.b.ownerSlug);
        if (ra == null || rb == null) continue;
        pairs.push([ra, rb]);
        for (const [side, r] of [
          [m.a, ra],
          [m.b, rb],
        ] as const) {
          const projectedTotal = liveTotals?.[side.ownerSlug]?.projected;
          if (projectedTotal != null) {
            const d = distribution(side.points, projectedTotal);
            fixed.set(r, { mean: d.mean, sd: Math.sqrt(d.variance) });
          } else {
            // No live projection: fall back to the pregame optimum.
            const mean = before?.get(week)?.get(r)?.total ?? 0;
            fixed.set(r, { mean, sd: pregameSd(mean) });
          }
        }
      }
      return { pairs, fixed };
    },
    [teams, season, liveTotals, before],
  );

  // ------------------------------------------------------------- the seasons
  // There is a week left to play out — regular season or playoffs. Once the
  // final is scored there is nothing to simulate and the table goes away.
  const available = firstOpen <= format.finalWeek;
  const odds = useMemo((): Array<Map<number, Odds>> | null => {
    if (!before || !gamesReady || !available || teams.length === 0) return null;
    const totals = (L: Lineups) =>
      new Map([...L].map(([w, m]) => [w, new Map([...m].map(([r, l]) => [r, l.total]))]));

    const regular: Array<{
      week: number;
      games: Array<readonly [number, number]>;
      fixed?: Map<number, ScoreDist>;
    }> = [];
    // A live REGULAR-season week counts at its live odds, like the analyzer.
    if (liveWeek && liveWeek <= format.regularSeasonWeeks) {
      const { pairs, fixed } = fixedForWeek(liveWeek);
      regular.push({ week: liveWeek, games: pairs, fixed });
    }
    for (const w of openWeeks) {
      if (w > format.regularSeasonWeeks) break;
      regular.push({ week: w, games: fixtures.get(w) ?? [] });
    }
    // A live PLAYOFF week counts at its live odds too, through `playoffFixed`
    // — the regular `fixed` cannot reach a week that is not a regular week.
    const playoffFixed =
      liveWeek && liveWeek >= format.playoffWeekStart
        ? { week: liveWeek, fixed: fixedForWeek(liveWeek).fixed }
        : undefined;
    return simulate({
      teams: teamStates,
      regular,
      playoffWeeks: range(format.playoffWeekStart, format.finalWeek),
      playoffFixed,
      means: [totals(before)],
      playoffTeams: format.playoffTeams,
      playoffRounds: format.playoffRounds,
      toilet: espn ? "ladder" : "bracket",
      sims: SIMS,
      seed: SEED,
    });
  }, [before, gamesReady, available, teams, liveWeek, openWeeks, fixtures, fixedForWeek, teamStates, format, espn]);

  const label = useCallback((t: LiveTeam | null | undefined) => (t ? teamLabel(t, owners) : "—"), [owners]);

  if (!live || live.unavailable || teams.length === 0) return null;
  return (
    <LeagueOdds
      teams={teams}
      label={label}
      odds={odds}
      hasTrade={false}
      involved={new Set()}
      available={available}
      legend="Simulated 20,000 times from where the league stands today."
    />
  );
}
