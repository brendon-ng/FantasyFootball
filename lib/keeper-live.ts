"use client";

import { useEffect, useState } from "react";
import { refKey, type LeagueRef } from "@/lib/league-ref";
import { leagueMoves, type LeagueMove } from "@/lib/live";
import { applyLiveMoves, type LiveAdjustment } from "@/lib/keeper-live-core";

import type { KeeperContract } from "@/lib/types";

/**
 * Applies not-yet-finalized transactions to the baked keeper contracts.
 *
 * THE WHOLE SEASON SINCE THE DRAFT, NOT JUST THE PRESEASON. `resolveKeepers`
 * rolls the cycle at the draft and stops there — the draft is its roster
 * snapshot — so every waiver, free-agent pickup and trade from then until the
 * season finalizes reaches a contract ONLY through here. It used to probe four
 * weeks, so from week 5 on nothing was priced: in December 2026 Den Ops had 43
 * rostered players missing from the board (the Jets defence among them) and 14
 * more showing the previous owner's price.
 *
 * IT NEEDS EVERY CONTRACT, OWNED OR NOT. A pickup of a player somebody else
 * once drafted is priced off that old contract (min of R11 and his original
 * round), and the roster reconciliation below can only reassign a contract it
 * was given. Callers that narrowed to owned contracts first hid every player
 * whose last committed owner had dropped him.
 *
 * WHAT THIS IS STILL FOR, now that transactions archive ahead of scoring.
 * `sync` fetches them through `settings.leg` rather than the last scored week,
 * so a preseason trade is committed by the next daily `archive.yml` run — hours,
 * not the month it used to be. This closes the remaining gap: the window between
 * a move processing and that run, plus the wait for the next scheduled deploy,
 * which together can still be a day. Bylaws 1.7.2.4 reprice a dropped-and-
 * re-added player, so a board that is a day stale is wrong exactly when it is
 * being used to decide keepers.
 *
 * MATCHUPS still wait for scoring; only transactions run ahead. Anything here
 * that reads a week's POINTS would still be held to the old horizon.
 *
 * AN ADJUSTMENT MARKS A DIFFERENCE, NOT AN EVENT, and that distinction is what
 * makes the gold dot clear on its own. `fromWeek` is 1, so Sleeper keeps
 * returning a preseason trade for as long as the league exists — noting it
 * whenever it is SEEN meant the dot would still be there months after derive had
 * baked the move in. Every branch below therefore compares against the committed
 * contract and stays silent when they already agree, which also means this needs
 * no knowledge of when sync or derive last ran.
 *
 * WHY A PRESEASON MOVE STAYS MARKED FOR WEEKS. `resolveKeepers` only walks
 * FINISHED seasons and seasons with an ARCHIVED DRAFT, so an in-progress
 * pre-draft season contributes nothing to a contract however promptly its
 * transactions are archived — `raw/<season>/transactions` fills up daily while
 * `keepers.json` does not move. The dot is telling the truth for that whole
 * window; it clears when the draft is archived and the cycle turns.
 *
 * THE RULES HERE MIRROR `resolveKeepers()` IN scripts/derive.ts. If one changes,
 * change both — the derived value and the live adjustment must agree or a
 * contract will flicker as a week finalizes.
 */

export type { LiveAdjustment };

/**
 * Weeks to probe: every week a season can have. Preseason moves land on leg 1,
 * and everything after the draft matters until derive finalizes the season. A
 * week not reached yet comes back empty — about 18 small requests, once.
 */
const PROBE_WEEKS = 18;

export function useLiveContracts({
  leagueRef,
  fromWeek,
  contracts,
  rosterToOwner,
  liveRosterPlayers,
  rostersReady,
  undraftedFreeAgentRound = 11,
  maxKeeps = 2,
  since = null,
}: {
  leagueRef: LeagueRef | null;
  /** First week not yet baked into the derived data. */
  fromWeek: number;
  contracts: KeeperContract[];
  /** roster_id -> owner slug, from the live rosters. */
  rosterToOwner: Map<number, string>;
  /** owner slug -> player_ids currently rostered, from the live rosters. */
  liveRosterPlayers: Map<string, Set<string>>;
  rostersReady: boolean;
  undraftedFreeAgentRound?: number;
  maxKeeps?: number;
  /** End of a draft the baked contracts already include; see `getDraftCompletedAt`. */
  since?: number | null;
}): { contracts: KeeperContract[]; adjustments: LiveAdjustment[]; ready: boolean } {
  const [txns, setTxns] = useState<LeagueMove[] | null>(null);
  // `refKey` stands in for `leagueRef`, a fresh object on every render.
  const key = refKey(leagueRef);

  useEffect(() => {
    if (!leagueRef) return;
    let cancelled = false;

    (async () => {
      try {
        const moves = await leagueMoves(leagueRef, fromWeek, PROBE_WEEKS);
        if (!cancelled) setTxns(moves);
      } catch {
        // Fail soft: the baked contracts are still shown, just unadjusted.
        if (!cancelled) setTxns([]);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, fromWeek]);

  if (!leagueRef) return { contracts, adjustments: [], ready: true };
  if (!txns || !rostersReady) return { contracts, adjustments: [], ready: false };

  const applied = applyLiveMoves({
    contracts,
    moves: txns,
    rosterToOwner,
    liveRosterPlayers,
    undraftedFreeAgentRound,
    maxKeeps,
    since,
  });
  return { ...applied, ready: true };
}
