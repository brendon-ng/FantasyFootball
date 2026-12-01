/**
 * Every team's current and live-projected total for the week, from the three
 * feeds `useLiveTotals` fetches — the pure half, so the browser hook and the
 * odds recorder (`scripts/odds.ts`) compute it the same way.
 *
 * ONE IMPLEMENTATION FOR TWO CALLERS. The home page's standings odds are built
 * on these totals, and the recorded odds history has to be the same number the
 * standings showed at that moment — a second copy would drift on the first rule
 * to change, and the chart would quietly stop agreeing with the table beside it.
 */

import type { LiveMatchup, LiveSeason } from "../types.ts";
import { defenseProjection, liveProjection } from "../win-probability.ts";

/**
 * Is this lineup slot a team defence?
 *
 * The two providers say so differently. ESPN fills `position` from its own
 * slot map, so "DEF" is right there. Sleeper leaves `position` null on a
 * matchup payload — but its D/ST player ids ARE the team abbreviation, all 32
 * of them, and the only other non-numeric id in the index belongs to a single
 * `espn-` prefixed player the pattern excludes.
 */
export function isDefense(slot: { id: string; position: string | null }): boolean {
  return slot.position === "DEF" || /^[A-Z]{2,4}$/.test(slot.id);
}

export interface LiveTotals {
  byTeam: Map<string, { current: number; projected: number; done: boolean }>;
  byPlayer: Record<string, { projected: number; done: boolean }>;
}

/**
 * `clockBy` is NFL team -> seconds left (`fetchNflClock`), `projById` the
 * week's pregame projections where the provider did not put them on the lineup,
 * `defBy` the decomposed defence projections. Null when no team could be
 * totalled.
 */
export function liveTotals(
  live: LiveSeason,
  clockBy: Record<string, number>,
  projById: Record<string, number> | null,
  defBy: Record<string, number> | null,
): LiveTotals | null {
  /** Per player, for the lineup rows. Filled as the totals are built. */
  const byPlayer: Record<string, { projected: number; done: boolean }> = {};

  /**
   * A side's projected final, summed over its STARTERS.
   *
   * Null if the lineup is missing or any starter has no projection from either
   * source — a total built from a partial lineup understates that team, which
   * would hand somebody else a probability they have not earned.
   */
  const totalOf = (side: LiveMatchup["a"]): { projected: number; done: boolean } | null => {
    const lineup = side.lineup?.filter((p) => p.started);
    if (!lineup?.length) return null;
    let total = 0;
    // Whether this team's score can still MOVE. Only used by the certainty
    // check in `lockedIntoLast`; the probability does not need it.
    let done = true;
    for (const p of lineup) {
      /**
       * AN UNPROJECTED PLAYER IS WORTH 0, not a reason to give up on the team.
       *
       * Sleeper publishes a line for essentially every player but a `pts_ppr`
       * for only the ones it has actually projected, so a starter it has no
       * opinion on — A.J. Brown in week 2, no injury flag, simply no
       * projection — used to void his whole team. One card in five then had a
       * score with nothing under it, which reads as broken rather than as
       * missing data. Sleeper counts him as zero in its own total.
       *
       * The bail is kept for the case it was written for: no feed at all.
       * Then nothing is known about anybody and a total would be fiction.
       */
      const pre = p.projected ?? (projById ? (projById[p.id] ?? 0) : undefined);
      if (pre == null) return null;
      // A player on a bye has no game, so nothing is left for him to add — he
      // is absent from the clock feed entirely, which is the same `undefined`
      // a missing team would give. Both are treated as nothing-left, exactly
      // as the projection below already does, so the two cannot disagree
      // about whether a team has finished.
      const left = p.team ? (clockBy[p.team] ?? 0) : 0;
      if (left > 0) done = false;
      /**
       * A DEFENCE PROJECTS DIFFERENTLY FROM EVERYONE ELSE — see
       * `defenseProjection`. Most of its score is a claim about the game so
       * far rather than points in the bank, so it decays toward the pre-game
       * projection instead of being added to it.
       *
       * IN ORDER OF PREFERENCE: the decomposed model first — it reads the stat
       * line and can tell a banked pick-six from a shutout that is only true so
       * far. Failing that, ESPN's weighted average, which at least decays
       * rather than banking. The offence blend is not used for a defence at
       * all. Kickers use the offence model, which is what ESPN does and what
       * the fit confirmed.
       */
      const projected = isDefense(p)
        ? (defBy?.[p.id] ?? defenseProjection(p.points, pre, left))
        : liveProjection(p.points, pre, left);
      byPlayer[p.id] = { projected, done: left <= 0 };
      total += projected;
    }
    return { projected: total, done };
  };

  const out = new Map<string, { current: number; projected: number; done: boolean }>();
  for (const m of live.matchups) {
    for (const side of [m.a, m.b]) {
      const t = totalOf(side);
      if (t == null) continue;
      out.set(side.ownerSlug, { current: side.points, ...t });
    }
  }
  return out.size ? { byTeam: out, byPlayer } : null;
}
