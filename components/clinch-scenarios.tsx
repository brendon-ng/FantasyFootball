"use client";

import { useMemo } from "react";

import { Panel, PanelHeader, fmt } from "@/components/ui";
import {
  clinchOdds,
  clinchScenarios,
  marginFor,
  type ClinchTarget,
  type Scenario,
  type TeamClinch,
  type WeekDist,
} from "@/lib/clinch";
import type { LiveWeekGame } from "@/lib/live/types";
import type { LiveSeason } from "@/lib/types";

/**
 * What each team needs THIS WEEK to clinch a playoff spot or a first-round bye.
 *
 * The maths is `lib/clinch.ts`; this is the phrasing. RENDERS NOTHING unless
 * somebody has a scenario — a panel saying nobody can clinch is noise for most
 * of the season, and teams that have already clinched are a footnote to it,
 * not a reason for it.
 *
 * THE SEEDING RULES ARE THE LEAGUE'S, from the rules files: how many teams make
 * it, how many get a bye, and the tiebreaker. Only points for is modelled, so a
 * league with any other tiebreaker gets no panel rather than a wrong one.
 *
 * ORDERED BY HOW LIKELY, with the chance printed beside every line. Teams run
 * most likely to clinch first; a team's scenarios keep the fewest-conditions
 * order and break ties most likely first. The chances come from `clinchOdds`,
 * on the season odds' own distributions for this week, so they move live with
 * the scores. Until those load, teams sit in standings order with no numbers.
 *
 * NAMES ARE FIRST NAMES, full only where two teams share one — a scenario names
 * four or five teams and full names would wrap every line. Every name carries
 * `data-owner`, so a viewer's own team lights up wherever it is mentioned.
 */
export function ClinchScenarios({
  live,
  games,
  ownerNames,
  regularSeasonWeeks,
  playoffTeams,
  byes,
  tiebreaker,
  records,
  dists,
}: {
  live: LiveSeason;
  games: Record<number, LiveWeekGame[]>;
  ownerNames: Record<string, string>;
  regularSeasonWeeks: number;
  playoffTeams: number;
  byes: number;
  tiebreaker: string;
  /** The league's record single-week team scores under this season's lineup; see `getScoreRecords`. */
  records: { high: number; low: number };
  /** Each team's score distribution this week, from `useSeasonOdds`; null while loading. */
  dists: ReadonlyMap<number, WeekDist> | null;
}) {
  // The first week not fully scored. Scenarios are about its FINAL results, so
  // they stand all week, live games included, until the platform scores it.
  const week = (live.lastScoredLeg ?? 0) + 1;

  // THE IMPOSSIBLE BAR: no team scores more than 110% of the league's record
  // week or less than 90% of its record low, so the most one team can outscore
  // another is the gap between those, per week. Past that, a points condition
  // cannot happen.
  const ceiling = records.high * 1.1;
  const floor = records.low * 0.9;
  const margins = useMemo(() => {
    const perWeek = ceiling - floor;
    return Array.from({ length: regularSeasonWeeks + 2 }, (_, k) => k * perWeek);
  }, [ceiling, floor, regularSeasonWeeks]);

  const result = useMemo(() => {
    if (tiebreaker !== "points-for" || live.unavailable || week > regularSeasonWeeks) return null;
    const fixtures = new Map<number, Array<readonly [number, number]>>();
    for (let w = week; w <= regularSeasonWeeks; w++) {
      fixtures.set(
        w,
        (games[w] ?? [])
          .filter((g) => g.sides.length === 2)
          .map((g) => [g.sides[0].rosterId, g.sides[1].rosterId] as const),
      );
    }
    const input = { teams: live.teams, week, fixtures, regularSeasonWeeks, playoffTeams, byes, margins };
    return {
      pairs: fixtures.get(week) ?? [],
      playoffs: clinchScenarios(input, "playoffs"),
      bye: byes > 0 ? clinchScenarios(input, "bye") : [],
    };
  }, [live, games, week, regularSeasonWeeks, playoffTeams, byes, tiebreaker, margins]);

  // Recomputed as the live distributions move; the scenarios themselves only
  // change when the standings do.
  const odds = useMemo(() => {
    if (!result || !dists) return null;
    return {
      playoffs: clinchOdds(result.playoffs, result.pairs, dists),
      bye: clinchOdds(result.bye, result.pairs, dists),
    };
  }, [result, dists]);

  // Standings order — wins (a tie half), then points for — for the clinched
  // footnote, and for ties and the moment before the odds arrive.
  const standing = useMemo(() => {
    const ranked = [...live.teams].sort(
      (a, b) => b.wins + b.ties / 2 - (a.wins + a.ties / 2) || b.pointsFor - a.pointsFor,
    );
    return new Map(ranked.map((t, i) => [t.rosterId, i]));
  }, [live.teams]);

  // First names, falling back to the full name where two teams share one.
  const labels = useMemo(() => {
    const first = (slug: string) => (ownerNames[slug] ?? slug).split(" ")[0];
    const base = new Map(
      live.teams.map((t) => {
        const slugs = t.ownerSlugs?.length ? t.ownerSlugs : [t.ownerSlug];
        return [t.rosterId, slugs.length > 1 ? slugs.map(first).join(" & ") : first(slugs[0])];
      }),
    );
    const count = new Map<string, number>();
    for (const v of base.values()) count.set(v, (count.get(v) ?? 0) + 1);
    return new Map(
      live.teams.map((t) => {
        const label = base.get(t.rosterId)!;
        return [t.rosterId, (count.get(label) ?? 0) > 1 ? (ownerNames[t.ownerSlug] ?? label) : label];
      }),
    );
  }, [live.teams, ownerNames]);
  const slugOf = useMemo(() => new Map(live.teams.map((t) => [t.rosterId, t.ownerSlug])), [live.teams]);

  if (!result) return null;
  const withScenarios = (list: TeamClinch[]) => list.filter((t) => t.scenarios.length > 0);
  const byStanding = (a: TeamClinch, b: TeamClinch) =>
    (standing.get(a.rosterId) ?? 0) - (standing.get(b.rosterId) ?? 0);
  const sections: Array<{ target: ClinchTarget; title: string; list: TeamClinch[] }> = [
    { target: "playoffs", title: "Playoff spot", list: [...result.playoffs].sort(byStanding) },
    { target: "bye", title: "First-round bye", list: [...result.bye].sort(byStanding) },
  ];
  if (!sections.some((s) => withScenarios(s.list).length)) return null;

  const name = (id: number) => (
    <span className="font-medium text-chalk-100" data-owner={slugOf.get(id)}>
      {labels.get(id) ?? id}
    </span>
  );
  const pts = (n: number) => n.toFixed(2);

  // THE TEAM IN QUESTION LEADS EVERY LINE: its own result first, then its
  // points conditions — worded from its side, so it can lead even when its
  // game is not part of the scenario — and only then everybody else's games.
  const clause = (team: number, sc: Scenario) => {
    const game = (g: Scenario["games"][number]) => (
      <span key={`g${g.rosterId}`}>
        {name(g.rosterId)} {g.result === "win" ? "wins" : "loses"}
      </span>
    );
    return [
      ...sc.games.filter((g) => g.rosterId === team).map(game),
      ...sc.margins.map((m) => (
        <span key={`m${m.rival}`}>
          {name(m.team)}{" "}
          {m.by < 0 ? (
            <>
              {m.headToHead ? "beats" : "outscores"} {name(m.rival)} by at least{" "}
              <span className="tabular">{pts(-m.by)}</span>
            </>
          ) : (
            <>
              doesn&rsquo;t {m.headToHead ? "lose to" : "trail"} {name(m.rival)} by more than{" "}
              <span className="tabular">{pts(m.by)}</span>
            </>
          )}
        </span>
      )),
      ...sc.games.filter((g) => g.rosterId !== team).map(game),
    ];
  };

  const futureWeeks = regularSeasonWeeks - week;
  return (
    <Panel>
      <PanelHeader title="Clinching Scenarios" meta={`week ${week}`} />
      <div className="divide-y divide-ink-700">
        {sections.map(({ target, title, list }) => {
          const chances = odds?.[target] ?? null;
          const teamChance = (t: TeamClinch) => chances?.get(t.rosterId)?.clinch ?? 0;
          // Most likely first; standings order (already applied) breaks ties.
          const teams = chances ? withScenarios(list).sort((a, b) => teamChance(b) - teamChance(a)) : withScenarios(list);
          const clinched = list.filter((t) => t.clinched);
          if (!teams.length) return null;
          return (
            <section key={target} className="px-4 py-3 sm:px-5">
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-chalk-500">{title}</h3>
              <ul className="mt-2 space-y-3">
                {teams.map((t) => {
                  const own = chances?.get(t.rosterId) ?? null;
                  // Fewest conditions first, as `lib/clinch` returns them;
                  // equal counts most likely first.
                  const size = (sc: Scenario) => sc.games.length + sc.margins.length;
                  const ordered = t.scenarios
                    .map((sc, i) => ({ sc, p: own?.scenarios[i] ?? null }))
                    .sort((a, b) => size(a.sc) - size(b.sc) || (b.p ?? 0) - (a.p ?? 0));
                  return (
                    <li key={t.rosterId} className="text-sm">
                      <div className="flex items-baseline gap-2">
                        <span className="min-w-0 flex-1">
                          {name(t.rosterId)} <span className="text-chalk-500">clinches with</span>
                        </span>
                        {own ? (
                          <span
                            className="tabular shrink-0 text-xs font-semibold text-chalk-100"
                            title="Chance of clinching this week: any one of these happening"
                          >
                            {fmt.pctWhole(own.clinch)}
                          </span>
                        ) : null}
                      </div>
                      <ul className="mt-1 space-y-0.5 text-chalk-300">
                        {ordered.map(({ sc, p }, i) => (
                          <li key={i} className="flex gap-2">
                            <span className="w-5 shrink-0 text-right text-[11px] leading-5 text-chalk-600">
                              {i === 0 ? "" : "or"}
                            </span>
                            <span className="min-w-0 flex-1">
                              {clause(t.rosterId, sc).map((c, j) => (
                                <span key={j}>
                                  {j > 0 ? <span className="text-chalk-600"> and </span> : null}
                                  {c}
                                </span>
                              ))}
                            </span>
                            {p != null ? (
                              <span
                                className="tabular shrink-0 text-[11px] leading-5 text-chalk-500"
                                title="Chance all of this happens"
                              >
                                {fmt.pctWhole(p)}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </li>
                  );
                })}
              </ul>
              {clinched.length ? (
                <p className="mt-3 text-xs text-chalk-500">
                  Already clinched:{" "}
                  {clinched.map((t, i) => (
                    <span key={t.rosterId}>
                      {i > 0 ? ", " : ""}
                      {name(t.rosterId)}
                    </span>
                  ))}
                </p>
              ) : null}
            </section>
          );
        })}
      </div>
      <p className="border-t border-ink-700 px-4 py-2.5 text-[11px] leading-relaxed text-chalk-600 sm:px-5">
        Seeded by wins, then points for. Each line&rsquo;s percentage is the chance all of it happens, from this
        week&rsquo;s projections and live scores; a team&rsquo;s total counts scenarios that overlap once.{" "}
        {futureWeeks > 0 ? (
          <>
            Before the final week, points for only breaks a tie where one team leads by more than{" "}
            {marginFor(margins, futureWeeks + 1).toFixed(0)}, which {futureWeeks + 1} weeks cannot close even if the
            leader scores {floor.toFixed(0)} every week and the other team {ceiling.toFixed(0)}. Anything closer could
            still change, so no margin this week clinches anything.
          </>
        ) : (
          <>
            Points conditions are on this week&rsquo;s final scores, leaving out any that would need one team to outscore
            another by more than {marginFor(margins, 1).toFixed(0)}.
          </>
        )}{" "}
        Impossible means a team scoring above {ceiling.toFixed(0)} or below {floor.toFixed(0)} in a week — 10% past
        this league&rsquo;s records of {records.high.toFixed(2)} and {records.low.toFixed(2)}, counting only full
        lineups of today&rsquo;s shape with nobody on a bye or sitting out. A tied game is not covered.
      </p>
    </Panel>
  );
}
