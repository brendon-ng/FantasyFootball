import Link from "next/link";
import { notFound } from "next/navigation";

import { BackLink } from "@/components/back-link";

import { DraftPicks } from "@/components/draft-picks";
import { FinishChart } from "@/components/finish-chart";
import { OwnerContracts } from "@/components/owner-contracts";
import { TradeList } from "@/components/trade-list";
import { TrophyCase } from "@/components/trophy-case";
import { Col, ListHeader, Panel, PanelHeader, Stat, fmt, placeColor } from "@/components/ui";
import {
  features,
  getAdp,
  getDraftCompletedAt,
  getKeepers,
  getLeagueRefs,
  getOwnerMap,
  getOwnerRecords,
  getOwners,
  getPickHandoffs,
  getPickOutcomes,
  getPlayers,
  getRules,
  getSeasons,
  getTradeParties,
  getTradeReturns,
  getTrades,
  getUserIdToSlug,
  getWeeklyLows,
  seasonsWithPages,
  teamSeasonFor,
  weeklyCoverage,
} from "@/lib/data";

export const dynamicParams = false;
export function generateStaticParams() {
  return getOwners().map((o) => ({ slug: o.slug }));
}

export default async function OwnerPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const coverage = weeklyCoverage();
  const owners = getOwnerMap();
  const owner = owners.get(slug);
  if (!owner) notFound();

  const record = getOwnerRecords().find((r) => r.ownerSlug === slug);
  const seasons = getSeasons().filter((s) => s.finalized).sort((a, b) => b.season - a.season);
  const players = getPlayers();
  const ownerNames = Object.fromEntries(getOwners().map((o) => [o.slug, o.name]));
  // Newest first: a recent deal is the one people are still arguing about.
  // Credited, not party: a co-owner is not on the trade record itself.
  const tradeParties = getTradeParties();
  const trades = getTrades()
    .filter((t) => tradeParties[t.id]?.some((side) => side.includes(slug)))
    .reverse();
  const outcomes = getPickOutcomes();
  const returns = getTradeReturns();
  const handoffs = getPickHandoffs();
  // Every trade, so the modal can open one this page does not list.
  const allTrades = Object.fromEntries(getTrades().map((t) => [t.id, t]));
  const adp = getAdp();
  const { draftRounds } = getRules();
  const upcoming = Math.max(...getSeasons().map((x) => x.season), 0) + 1;
  const upcomingLeagueRef = getLeagueRefs()[String(upcoming)] ?? null;
  const contracts = getKeepers().final.filter((c) => c.ownerSlug === slug);
  /**
   * EVERY owned contract, for the components that reconcile against live rosters.
   *
   * Filtering to this owner FIRST hides incoming trades: a player acquired since
   * the last archive still has the SENDING owner on his committed contract, so
   * pre-filtering drops him before `useLiveContracts` can reassign him and he can
   * never appear. Outgoing moves worked, which is what made it look like a
   * rounding error rather than a hole — the profile was simply short by however
   * many players the owner had received. `/keepers` was right all along because
   * it hands the live layer the whole league.
   */
  // Unowned contracts too: a free-agent pickup of a player someone once
  // drafted is priced off his old contract, and only the live layer can see
  // that he has been picked up. See `useLiveContracts`.
  const leagueContracts = getKeepers().final;
  // Counted from every season on record, so it is a career tally.
  const myLows = getWeeklyLows().filter((w) => w.ownerSlug === slug);
  const weeklyLows = myLows.length;
  const lowsBySeason = new Map<number, number>();
  for (const w of myLows) lowsBySeason.set(w.season, (lowsBySeason.get(w.season) ?? 0) + 1);
  const name = (s: string | null | undefined) => (s && owners.get(s)?.name) || "—";

  // Placement history needs each season's team count: 10th of 12 and 10th of 10
  // are very different results, and the chart has to say which.
  const teamsBySeason = new Map(getSeasons().map((x) => [x.season, x.teams]));
  const finishPoints = (record?.finishes ?? [])
    .slice()
    .sort((a, b) => a.season - b.season)
    .map((f) => ({
      season: f.season,
      place: f.place,
      teams: teamsBySeason.get(f.season) ?? 10,
    }));

  const honours = (record?.finishes ?? [])
    .filter((f) => f.place != null && f.place <= 3)
    .map((f) => ({ season: f.season, place: f.place as number }));
  const lastPlaceSeasons = (record?.finishes ?? [])
    .filter((f) => f.place != null && f.place === (teamsBySeason.get(f.season) ?? 10))
    .map((f) => f.season);

  // Sort opponents by how well this owner does against them.
  const vs = Object.entries(record?.vs ?? {}).sort(([, a], [, b]) => {
    const pa = a.wins / Math.max(1, a.wins + a.losses + a.ties);
    const pb = b.wins / Math.max(1, b.wins + b.losses + b.ties);
    return pb - pa;
  });

  return (
    <div className="space-y-5 sm:space-y-6">
      <div>
        <BackLink fallback={{ href: "/history/", label: "History" }} />
        <div className="mt-1 flex flex-wrap items-center gap-2.5">
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{owner.name}</h1>
          {!owner.active ? (
            <span
              className="rounded-full border border-ink-500 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-chalk-500"
              title="No longer in the league; kept for the historical record"
            >
              Former owner
            </span>
          ) : null}
        </div>
        {owner.coOwnedWith.length ? (
          <p className="mt-1 text-sm text-chalk-500">
            Co-owned with{" "}
            {owner.coOwnedWith.map((c, i) => (
              <span key={c}>
                {i > 0 ? ", " : ""}
                <Link href={`/owners/${c}/`} className="hover:text-accent">
                  {name(c)}
                </Link>
              </span>
            ))}
            . Their record is credited to both.
          </p>
        ) : null}
      </div>

      {record ? (
        <>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-6">
            <Stat
              label="All-time"
              value={fmt.record(record.wins, record.losses, record.ties)}
              sub={fmt.pct(record.winPct)}
            />
            <Stat label="Titles" value={record.championships} tone="gold" />
            <Stat
              label="Avg finish"
              value={record.averageFinish?.toFixed(1) ?? "—"}
              sub={`best ${record.bestFinish ?? "—"} · worst ${record.worstFinish ?? "—"}`}
            />
            <Stat
              label="Playoffs"
              value={`${record.playoffAppearances}/${record.seasonsPlayed}`}
            />
            <Stat
              label="Points for"
              value={fmt.pts1(record.pointsFor)}
              // Per-game is the comparable figure: seasons have run 13 and 14
              // weeks, and co-owners share a total across differing tenures.
              sub={`${fmt.pts1(record.pointsForPerGame)} per game`}
            />
            {/* Weekly lows ride along as this tile's subtitle rather than taking
                a fifth slot, which would wrap to a row of one. */}
            <Stat
              label="Last places"
              value={record.lastPlaces}
              sub={
                features().weeklyLowPunishment
                  ? `${weeklyLows} weekly low${weeklyLows === 1 ? "" : "s"}`
                  : undefined
              }
            />
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            <Panel>
              <PanelHeader
                title="Trophy Case"
                meta={`${record.championships} title${record.championships === 1 ? "" : "s"}`}
              />
              <TrophyCase honours={honours} lastPlaces={lastPlaceSeasons} />
            </Panel>

            <Panel>
              <PanelHeader
                title="Finish by Season"
                meta={`${finishPoints.length} season${finishPoints.length === 1 ? "" : "s"}`}
              />
              <div className="px-4 pb-3 pt-2 sm:px-5">
                <FinishChart points={finishPoints} />
              </div>
            </Panel>
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            <Panel>
              <PanelHeader title="Season by Season" />
              <div className="overflow-x-auto">
              <table className="w-full text-sm max-sm:min-w-max">
                <thead>
                  <tr className="border-b border-ink-600">
                    {(
                      [
                        ["Season", ""],
                        ["Seed", "Playoff seed, by wins then points for"],
                        ["Record", "Regular-season wins-losses-ties"],
                        ["PF", "Points For — regular-season points scored that season"],
                        // Only for leagues that punish the weekly low; the column
                        // would be a meaningless zero everywhere else.
                        ...(features().weeklyLowPunishment
                          ? ([["🚽", "Weeks finishing lowest in the league — punishments owed"]] as const)
                          : []),
                        ["Finish", "Final placement after playoffs"],
                      ] as const
                    ).map(([h, hint], i) => (
                      <th
                        key={h}
                        title={hint || undefined}
                        className={`eyebrow px-3 py-2 ${i === 0 ? "text-left" : "text-right"} ${hint ? "cursor-help" : ""}`}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {seasons.map((s) => {
                    const row = teamSeasonFor(s.standings, slug);
                    if (!row) return null;
                    return (
                      <tr key={s.season} className="border-b border-ink-700 last:border-0">
                        <td className="px-3 py-2">
                          <Link
                            href={`/history/${s.season}/`}
                            className="tabular font-medium transition-colors hover:text-accent"
                          >
                            {s.season}
                          </Link>
                        </td>
                        <td className="tabular px-3 py-2 text-right text-chalk-500">{row.seed}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2 text-right text-chalk-300">
                          {fmt.record(row.wins, row.losses, row.ties)}
                        </td>
                        <td className="tabular px-3 py-2 text-right text-chalk-500">
                          {fmt.pts1(row.pointsFor)}
                        </td>
                        {features().weeklyLowPunishment ? (
                          <td className="tabular px-3 py-2 text-right">
                            {lowsBySeason.get(s.season) ? (
                              <span className="text-loss">{lowsBySeason.get(s.season)}</span>
                            ) : (
                              <span className="text-chalk-600">—</span>
                            )}
                          </td>
                        ) : null}
                        <td
                          className={`tabular px-3 py-2 text-right font-bold ${placeColor(row.finalPlace)}`}
                        >
                          {row.finalPlace ? fmt.ordinal(row.finalPlace) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            </Panel>

            <Panel>
              <PanelHeader
                title="Head to Head"
                meta="all matchups · best first"
                // The ✻ is explained by the W-L column's own hint, so the legend
                // does not need to repeat it.
                legend={`Every matchup, regular season and postseason combined.${
                  coverage.missing.length
                    ? ` Week-by-week scores exist for ${coverage.label}; for ${coverage.missingLabel} only the postseason survived, so ${coverage.missing.length === 1 ? "that year contributes" : "those years contribute"} playoff and ladder matchups only.`
                    : ""
                }`}
              />
              <ListHeader>
                <Col className="flex-1">Opponent</Col>
                <Col className="hidden w-20 shrink-0 text-center sm:block" hint="Share of meetings won">
                  Win share
                </Col>
                <Col
                  className="w-[74px] shrink-0 text-right"
                  hint="Wins-losses against this opponent, all meetings. ✻ marks a record that includes postseason games."
                >
                  W-L
                </Col>
                <Col
                  className="hidden w-16 shrink-0 text-right sm:block"
                  hint="Points For — total scored against this opponent"
                >
                  PF
                </Col>
              </ListHeader>
              <ul className="divide-y divide-ink-700">
                {vs.map(([opp, h]) => {
                  const games = h.wins + h.losses + h.ties;
                  const pct = games ? h.wins / games : 0;
                  return (
                    <li key={opp} className="flex items-center gap-3 px-4 py-2.5">
                      <Link
                        href={`/h2h/${[slug, opp].sort().join("-vs-")}/`}
                        className="min-w-0 flex-1 truncate text-sm font-medium transition-colors hover:text-accent"
                      >
                        {name(opp)}
                      </Link>
                      {/* Bar makes the split scannable without reading digits. */}
                      <span className="hidden h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-loss/30 sm:block">
                        <span
                          className="block h-full rounded-full bg-win"
                          style={{ width: `${pct * 100}%` }}
                        />
                      </span>
                      {/* Marker sits LEFT of the value in its own fixed slot,
                          so the numbers stay in a straight column whether or
                          not a row carries one. */}
                      <span
                        className="flex shrink-0 items-baseline gap-1"
                        title={
                          h.playoff.wins + h.playoff.losses + h.playoff.ties
                            ? `${fmt.record(h.playoff.wins, h.playoff.losses, h.playoff.ties)} of these were postseason meetings`
                            : "No postseason meetings"
                        }
                      >
                        <span className="w-2 text-right text-[10px] text-chalk-600" aria-hidden>
                          {h.playoff.wins + h.playoff.losses + h.playoff.ties ? "✻" : ""}
                        </span>
                        <span className="tabular w-16 whitespace-nowrap text-right text-sm text-chalk-300">
                          {fmt.record(h.wins, h.losses, h.ties)}
                        </span>
                      </span>
                      <span className="tabular hidden w-16 shrink-0 text-right text-[11px] text-chalk-600 sm:block">
                        {fmt.pts1(h.pointsFor)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </Panel>
          </div>
        </>
      ) : null}

      {features().keepers ? (
        <Panel>
          <PanelHeader
            title="Keeper Contracts"
            meta={`${contracts.filter((c) => !c.expired).length} eligible`}
            href="/keepers/"
            hrefLabel="Full tracker"
            legend={
              <>
                Columns: <span className="text-chalk-400">position</span> ·{" "}
                <span className="text-chalk-400">player</span> ·{" "}
                <span className="text-chalk-400">ADP and value vs market</span> ·{" "}
                <span className="text-chalk-400">keeps left</span> ·{" "}
                <span className="text-chalk-400">round it costs to keep</span>
              </>
            }
          />
          <OwnerContracts
            draftRounds={draftRounds}
            ownerSlug={slug}
            contracts={leagueContracts}
            movesSince={getDraftCompletedAt(upcoming)}
            players={players}
            adp={Object.fromEntries(adp.byPlayer)}
            userIdToSlug={getUserIdToSlug()}
            leagueRef={upcomingLeagueRef}
            maxKeepers={4}
          />
        </Panel>
      ) : null}

      <DraftPicks
        adp={Object.fromEntries(adp.byPlayer)}
        ownerSlug={slug}
        leagueRef={upcomingLeagueRef}
        season={upcoming}
        draftRounds={17}
        maxKeepers={4}
        contracts={leagueContracts}
        players={players}
        userIdToSlug={getUserIdToSlug()}
        ownerNames={Object.fromEntries(getOwners().map((o) => [o.slug, o.name]))}
      />
    {trades.length ? (
      <Panel>
        <PanelHeader
          title="Trades"
          meta={`${trades.length} deal${trades.length === 1 ? "" : "s"}`}
          href="/trades/"
          hrefLabel="All trades"
        />
        <TradeList
            historySeasons={seasonsWithPages()}
                  trades={trades}
                  players={players}
                  ownerNames={ownerNames}
                  outcomes={outcomes}
                  returns={returns}
                  handoffs={handoffs}
                  allTrades={allTrades}
                />
      </Panel>
    ) : null}
    </div>
  );
}
