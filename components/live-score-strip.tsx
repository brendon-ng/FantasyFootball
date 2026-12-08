"use client";

import { useMemo } from "react";

import { MatchupCards } from "@/components/matchup-cards";
import type { getScoreStrip } from "@/lib/data";
import { useLastPlaceOdds, useLiveProjections, useLiveSeason } from "@/lib/live";

/**
 * The home page's live scoreboard strip, for a page that has no live season of
 * its own to hand it.
 *
 * THE SAME `MatchupCards`, configured the way the home page configures it:
 * projected finals for every league, and the weekly-low bars and markers only
 * where the league plays that game. Every rule about what a card may claim
 * lives in the cards, so this only fetches.
 *
 * Renders nothing outside a season — `MatchupCards` returns null with no
 * matchups — so a page can mount it unconditionally.
 */
export function LiveScoreStrip({
  initial,
  refBySeason,
  ownerNames,
  userIdToSlug,
  teamByPlayer,
  thresholds,
  h2h,
  archivedThrough,
  archivedIds,
  upcomingIds,
  weeklyLowPunishment,
  regularSeasonWeeks,
}: Awaited<ReturnType<typeof getScoreStrip>>) {
  const live = useLiveSeason(refBySeason, initial, userIdToSlug, teamByPlayer);
  const ref = refBySeason[String(live?.season ?? "")] ?? null;
  const projections = useLiveProjections(live, ref);
  const lastPlace = useLastPlaceOdds(weeklyLowPunishment ? live : null, ref, regularSeasonWeeks);
  const punishmentOdds = useMemo(
    () => Object.fromEntries((lastPlace ?? []).map((r) => [r.ownerSlug, r.odds])),
    [lastPlace],
  );
  const punishmentLocked = useMemo(
    () => (lastPlace ?? []).filter((r) => r.locked).map((r) => r.ownerSlug),
    [lastPlace],
  );
  if (!live) return null;
  return (
    <MatchupCards
      live={live}
      ownerNames={ownerNames}
      thresholds={thresholds}
      h2h={h2h}
      archivedThrough={archivedThrough}
      archivedIds={archivedIds}
      upcomingIds={upcomingIds}
      punishmentOdds={weeklyLowPunishment ? punishmentOdds : undefined}
      punishmentLocked={punishmentLocked}
      punishmentBars={weeklyLowPunishment}
      markWeeklyLow={weeklyLowPunishment}
      projections={projections ?? undefined}
    />
  );
}
