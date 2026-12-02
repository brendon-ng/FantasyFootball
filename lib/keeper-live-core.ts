import type { LeagueMove } from "./live/types.ts";
import type { KeeperContract } from "./types.ts";

/**
 * The rules half of `useLiveContracts`: pending moves applied to the baked
 * contracts, then ownership reconciled against the live rosters.
 *
 * Pure, so it runs under plain `node` against real Sleeper data — which is how
 * the December 2026 fix was checked. The hook is only the fetching.
 *
 * THE RULES MIRROR `resolveKeepers()` IN scripts/derive.ts. If one changes,
 * change both, or a contract will flicker the moment a season finalizes.
 */

export interface LiveAdjustment {
  playerId: string;
  note: string;
}

export function applyLiveMoves({
  contracts,
  moves: txns,
  rosterToOwner,
  liveRosterPlayers,
  undraftedFreeAgentRound,
  maxKeeps,
  since = null,
}: {
  /** EVERY baked contract, owned or not. */
  contracts: KeeperContract[];
  moves: LeagueMove[];
  /** roster_id -> owner slug, from the live rosters. */
  rosterToOwner: Map<number, string>;
  /** owner slug -> player_ids currently rostered, from the live rosters. */
  liveRosterPlayers: Map<string, Set<string>>;
  undraftedFreeAgentRound: number;
  maxKeeps: number;
  /**
   * Only moves AFTER this (epoch ms) count: the end of a draft the committed
   * contracts already include. Null before the draft, when every move is new.
   */
  since?: number | null;
}): { contracts: KeeperContract[]; adjustments: LiveAdjustment[] } {
  const byId = new Map(contracts.map((c) => [c.playerId, { ...c }]));
  const adjustments: LiveAdjustment[] = [];
  const note = (playerId: string, text: string) => adjustments.push({ playerId, note: text });
  // Not "since the last sync": these moves ARE archived daily, they just do not
  // reach a contract until the season finalizes. The week says when.
  const when = (t: LeagueMove) => (t.week > 1 ? `in week ${t.week}` : "in the preseason or week 1");

  for (const t of [...txns].filter((m) => since == null || m.ts > since).sort((a, b) => a.ts - b.ts)) {
    // Drops first, except in a trade where the drop side is the sending team.
    if (t.type !== "trade") {
      for (const playerId of Object.keys(t.drops)) {
        const c = byId.get(playerId);
        if (!c) continue;
        // Only a CHANGE is worth marking. See the note on state vs events below.
        if (c.ownerSlug !== null) {
          c.ownerSlug = null;
          note(playerId, `dropped ${when(t)}`);
        }
      }
    }

    for (const [playerId, rosterId] of Object.entries(t.adds)) {
      const owner = rosterToOwner.get(rosterId) ?? null;
      const prior = byId.get(playerId);

      if (t.type === "trade" || t.type === "commissioner") {
        if (prior && prior.ownerSlug !== owner) {
          prior.provenance = [
            ...prior.provenance,
            t.type === "trade"
              ? `traded to ${owner ?? "?"} ${when(t)} (contract inherited)`
              : `commissioner move to ${owner ?? "?"} ${when(t)} (contract unchanged)`,
          ];
          prior.ownerSlug = owner;
          note(playerId, t.type === "trade" ? `traded ${when(t)}` : `moved by the commissioner ${when(t)}`);
        }
        continue;
      }

      // No draft claim in force — never drafted, or went undrafted at a draft
      // since: an Undrafted Free Agent (1.7.2.4.1). Mirrors `resolveKeepers`.
      if (!prior || prior.originalDraftRound === null) {
        byId.set(playerId, {
          playerId,
          ownerSlug: owner,
          round: undraftedFreeAgentRound,
          keepsUsed: 0,
          keepsRemaining: maxKeeps,
          expired: false,
          origin: "undrafted-fa",
          startSeason: prior?.startSeason ?? 0,
          originalDraftRound: null,
          provenance: [
            ...(prior?.provenance ?? []),
            `undrafted FA pickup by ${owner ?? "?"} ${when(t)} — R${undraftedFreeAgentRound} value`,
          ],
        });
        const changed = !prior || prior.ownerSlug !== owner || prior.round !== undraftedFreeAgentRound || prior.origin !== "undrafted-fa";
        if (changed) note(playerId, `picked up ${when(t)} — R${undraftedFreeAgentRound}`);
      } else {
        // "11th round OR the round originally drafted, whichever is EARLIER."
        const base = prior.originalDraftRound ?? undraftedFreeAgentRound;
        const newRound = Math.min(undraftedFreeAgentRound, base);
        byId.set(playerId, {
          ...prior,
          ownerSlug: owner,
          round: newRound,
          keepsUsed: 0,
          keepsRemaining: maxKeeps,
          expired: false,
          origin: "reacquired",
          provenance: [
            ...prior.provenance,
            `re-acquired by ${owner ?? "?"} ${when(t)} — min(R${undraftedFreeAgentRound}, R${base}) = R${newRound}, contract reset`,
          ],
        });
        // Unchanged means derive has already replayed this pickup, so there is
        // nothing pending to mark.
        const changed =
          prior.ownerSlug !== owner ||
          prior.round !== newRound ||
          prior.keepsUsed !== 0 ||
          prior.origin !== "reacquired";
        if (changed && newRound !== prior.round) {
          note(playerId, `picked up ${when(t)} — cost is now R${newRound}, was R${prior.round}`);
        } else if (changed) {
          note(playerId, `picked up ${when(t)} — contract reset`);
        }
      }
    }
  }

  // The live roster is the authority on who holds whom; the transaction log is
  // not a complete record of roster mutation. Same rule derive applies to the
  // final snapshot of a finished season.
  for (const c of byId.values()) {
    const holder = [...liveRosterPlayers.entries()].find(([, ids]) => ids.has(c.playerId))?.[0] ?? null;
    if (holder !== c.ownerSlug) {
      if (!adjustments.some((a) => a.playerId === c.playerId)) {
        note(c.playerId, holder ? `now held by ${holder}` : "no longer rostered");
      }
      c.ownerSlug = holder;
    }
  }

  return { contracts: [...byId.values()], adjustments };
}
