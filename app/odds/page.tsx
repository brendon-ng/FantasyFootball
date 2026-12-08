import { BackLink } from "@/components/back-link";
import { LiveScoreStrip } from "@/components/live-score-strip";
import { OddsHistory } from "@/components/odds-history";
import { getLeagueRefs, getOwnerMap, getScoreStrip, pageTitle } from "@/lib/data";

export const generateMetadata = () => ({ title: pageTitle("Odds over time") });

/**
 * How the playoff, title and last-place odds moved over a season.
 *
 * Everything on the page is fetched in the browser from the `odds-history`
 * branch, which the odds recorder writes as games are played — see
 * `lib/odds-history.ts`. The build supplies only names and the seasons the
 * league has existed, so this page never needs a rebuild to stay current.
 *
 * Linked from the standings' odds columns, not the nav: it is the history of
 * those columns, and the standings are where somebody wonders how they got there.
 *
 * THE LIVE SCOREBOARD SITS ABOVE THE CHARTS, the same strip as the home page.
 * This page is mostly open on a Sunday, watching a line move, and the scores
 * moving it were a tab away.
 */
export default async function OddsPage() {
  const owners = Object.fromEntries(
    [...getOwnerMap().values()].map((o) => [o.slug, { name: o.name, firstName: o.firstName }]),
  );
  const seasons = Object.keys(getLeagueRefs())
    .map(Number)
    .sort((a, b) => a - b);
  return (
    <div className="space-y-5 sm:space-y-6">
      <BackLink fallback={{ href: "/", label: "Home" }} />
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Odds over time</h1>
        <p className="mt-1 text-sm text-chalk-500">
          Every team&apos;s chances of the playoffs, a bye, the title and last place, as they moved through the season.
        </p>
      </div>
      <LiveScoreStrip {...await getScoreStrip()} />
      <OddsHistory owners={owners} seasons={seasons} />
    </div>
  );
}
