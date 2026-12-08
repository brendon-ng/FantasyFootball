import { PunishmentTracker } from "@/components/punishment-tracker";
import { EmptyState, Panel } from "@/components/ui";
import {
  features,
  getConfig,
  getOwnerMap,
  getPunishmentLows,
  getPunishmentTeams,
  getSeasonPunishments,
  getSeasons,
  getScoreStrip,
  getLeagueRefs,
  getPlayerTeams,
  getOwners,
  getUserIdToSlug,
  pageTitle,
  punishmentsSource,
} from "@/lib/data";

export const generateMetadata = () => ({ title: pageTitle("Punishments") });

/**
 * The weekly punishment tracker.
 *
 * TWO SOURCES, JOINED HERE. Who lost each week and by how much is derived from
 * Sleeper at build time and passed down; what they owe for it lives in a Google
 * Sheet the league edits, fetched in the browser. Neither knows about the other
 * until this page, which is the point — the sheet gets to be a sheet, and every
 * loser still links to their profile and to the game they lost.
 */
export default async function PunishmentsPage() {
  // The route is generated in every league's build — static export makes them
  // all — but only one league plays this game. Same shape as /keepers in a
  // redraft league: say why rather than render an empty board.
  if (!features().weeklyLowPunishment) {
    return (
      <Panel>
        <EmptyState>
          This league does not punish its weekly low scorer.
        </EmptyState>
      </Panel>
    );
  }

  const names = Object.fromEntries(
    [...getOwnerMap().values()].map((o) => [o.slug, o.name]),
  );
  // The scoreboard strip's inputs, the same assembly the home page uses.
  const strip = await getScoreStrip();
  return (
    <PunishmentTracker
      seasons={getPunishmentLows()}
      teams={getPunishmentTeams()}
      names={names}
      activeOwners={getOwners().filter((o) => o.active).length}
      leagueRefs={getLeagueRefs()}
      initialLive={strip.initial}
      thresholds={strip.thresholds}
      h2h={strip.h2h}
      archivedThrough={strip.archivedThrough}
      archivedIds={strip.archivedIds}
      upcomingIds={strip.upcomingIds}
      regularSeasonWeeks={strip.regularSeasonWeeks}
      teamByPlayer={getPlayerTeams()}
      userIdToSlug={getUserIdToSlug()}
      drawTitle={pageTitle("Wheel of Punishments")}
      commissioner={getConfig().commissioner ?? null}
      seasonPunishments={Object.fromEntries(getSeasonPunishments())}
      lastPlaceBySeason={Object.fromEntries(
        getSeasons().map((x) => [x.season, x.lastPlace]),
      )}
      cloudinaryCloud={getConfig().cloudinaryCloudName ?? null}
      cloudinaryPreset={getConfig().cloudinaryUploadPreset ?? null}
      {...punishmentsSource()}
    />
  );
}
