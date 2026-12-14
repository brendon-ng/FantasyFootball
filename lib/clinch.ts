/**
 * Clinching scenarios: what each team needs THIS WEEK to lock up a playoff
 * spot, or a first-round bye, whatever happens afterwards.
 *
 * Pure and dependency-free, like `lib/trade-sim.ts`, so it runs under plain
 * `node` against live data — which is how it was checked (see the bottom of
 * this header).
 *
 * SEEDING IS WINS, A TIE HALF A WIN, THEN POINTS FOR — the `points-for`
 * tiebreaker every league here plays, read from the rules files. The caller
 * refuses any other tiebreaker rather than pretending this one applies.
 *
 * "IMPOSSIBLE" IS 10% PAST THE LEAGUE'S RECORDS. A points-for condition can
 * always be met in principle — nothing stops one team outscoring another by
 * 300 — so a strictly mathematical clinch would almost never exist and its
 * scenarios would be full of nonsense. `margins[k]` is the most one team can
 * outscore another over k weeks if nobody scores above 110% of the league's
 * record week or below 90% of its record low; the caller builds it from
 * `getScoreRecords`. Anything beyond is treated as impossible: a team that
 * could only be caught by a bigger swing counts as ahead on the tiebreak, and
 * a final-week condition needing one is never shown.
 *
 * HOW A SCENARIO IS FOUND:
 *
 * 1. Every combination of this week's results (2^games — 64 at most here).
 * 2. For each, the WORST CASE over every remaining week: the team loses all its
 *    later games (which only ever hurts it) and the rest of the league is
 *    arranged to put as many teams ahead of it as possible. That search is
 *    exact — a branch-and-bound over the remaining games, where a win given to
 *    a team that is already ahead, or can no longer get ahead, is never tried.
 * 3. Points for only matters against a team that can end level on wins. A
 *    lead the remaining weeks cannot possibly close is settled. Anything
 *    less is UNDECIDED BEFORE THE FINAL WEEK — a margin this week can be
 *    undone next week, so it never clinches anything and the rival is assumed
 *    to win the tiebreak. In the final week each such rival gets one
 *    condition — "does not outscore X by more than c" — and the minimal sets
 *    of those that make X safe are what the result needs on the points side.
 * 4. The per-outcome answers are folded into the shortest list of clauses that
 *    reproduces them EXACTLY (a set cover over cubes of game results), so "a
 *    win, OR a loss and a Lauren loss" rather than thirty-two rows.
 *
 * Verified by brute force: for random score lines the folded scenarios agree
 * with a direct check that enumerates every remaining game outright.
 */

export interface ClinchTeam {
  rosterId: number;
  wins: number;
  losses: number;
  ties: number;
  pointsFor: number;
}

export type ClinchTarget = "playoffs" | "bye";

export interface ClinchInput {
  teams: readonly ClinchTeam[];
  /** The week the scenarios are about: the first regular-season week not fully scored. */
  week: number;
  /** Week -> roster-id pairs, for `week` through the last regular-season week. */
  fixtures: ReadonlyMap<number, ReadonlyArray<readonly [number, number]>>;
  regularSeasonWeeks: number;
  playoffTeams: number;
  byes: number;
  /**
   * `margins[k]`: the most one team can possibly outscore another by over k
   * weeks. Index 0 is unused. Missing entries scale `margins[1]` by k.
   */
  margins: readonly number[];
}

/** One game result in a scenario, phrased from `rosterId`'s side. */
export interface GameClause {
  rosterId: number;
  result: "win" | "loss";
}

/**
 * A points condition: `rival` does not outscore `team` by more than `by` this
 * week. A negative `by` means `team` has to outscore `rival` by at least `-by`.
 */
export interface MarginClause {
  team: number;
  rival: number;
  by: number;
  /** The two play each other this week, so it is a margin of victory or defeat. */
  headToHead?: boolean;
}

export interface Scenario {
  games: GameClause[];
  margins: MarginClause[];
}

export interface TeamClinch {
  rosterId: number;
  target: ClinchTarget;
  /** Already locked in, whatever happens from here. */
  clinched: boolean;
  /** Ways to clinch this week, OR'd together; empty when already clinched or out of reach. */
  scenarios: Scenario[];
}

/** Wins with a tie as half, doubled so every comparison stays in integers. */
const halfWins = (t: ClinchTeam) => 2 * t.wins + t.ties;

/** `margins[k]`, falling back to k times the one-week figure. */
export function marginFor(margins: readonly number[], k: number): number {
  if (k <= 0) return 0;
  return margins[k] ?? (margins[1] ?? 0) * k;
}

/**
 * Can at least `spots` teams finish ahead of X?
 *
 * `score` is every team's doubled win total going into the games in `games`,
 * which X LOSES wherever it plays (the worst case, and always the worst case:
 * a win for X is a win denied to a rival). `passes[y]` says whether y finishes
 * above X when level on wins — points for.
 */
function eliminable(
  x: number,
  score: Int32Array,
  games: ReadonlyArray<readonly [number, number]>,
  passes: readonly boolean[],
  spots: number,
): boolean {
  const T = score.length;
  const base = Int32Array.from(score);
  const rest: Array<readonly [number, number]> = [];
  for (const [a, b] of games) {
    if (a === x) base[b] += 2;
    else if (b === x) base[a] += 2;
    else rest.push([a, b]);
  }
  const sx = base[x];
  // Wins still needed to get ahead of X: past it, or level with it if points for wins the tie.
  const need = new Int32Array(T);
  const left = new Int32Array(T);
  for (const [a, b] of rest) {
    left[a]++;
    left[b]++;
  }
  let sat = 0;
  for (let y = 0; y < T; y++) {
    if (y === x) continue;
    const gap = sx - base[y] + (passes[y] ? 0 : 1); // in half-wins
    need[y] = gap <= 0 ? 0 : Math.ceil(gap / 2);
    if (need[y] === 0) sat++;
  }
  if (sat >= spots) return true;

  const go = (i: number, sat: number): boolean => {
    if (sat >= spots) return true;
    // Upper bound: every unsatisfied team that could still get there does.
    let reachable = sat;
    for (let y = 0; y < T; y++) if (y !== x && need[y] > 0 && need[y] <= left[y]) reachable++;
    if (reachable < spots || i === rest.length) return false;
    const [a, b] = rest[i];
    left[a]--;
    left[b]--;
    // A win is only worth trying for a team that still needs one and can still get there.
    const useful = (y: number) => need[y] > 0 && need[y] <= left[y] + 1;
    const order = useful(a) && useful(b) ? (need[a] - left[a] <= need[b] - left[b] ? [a, b] : [b, a]) : useful(a) ? [a] : useful(b) ? [b] : [a];
    let found = false;
    for (const w of order) {
      const was = need[w];
      if (was > 0) need[w]--;
      found = go(i + 1, sat + (was === 1 ? 1 : 0));
      need[w] = was;
      if (found) break;
    }
    left[a]++;
    left[b]++;
    return found;
  };
  return go(0, sat);
}

interface Prepared {
  T: number;
  idOf: number[];
  indexOf: Map<number, number>;
  score: Int32Array;
  pf: Float64Array;
  thisWeek: Array<readonly [number, number]>;
  future: Array<readonly [number, number]>;
  futureWeeks: number;
}

function prepare(input: ClinchInput): Prepared | null {
  const T = input.teams.length;
  const idOf = input.teams.map((t) => t.rosterId);
  const indexOf = new Map(idOf.map((id, i) => [id, i]));
  const pair = (g: readonly [number, number]) => {
    const a = indexOf.get(g[0]);
    const b = indexOf.get(g[1]);
    return a == null || b == null ? null : ([a, b] as const);
  };
  const weekGames = (w: number) => {
    const list = input.fixtures.get(w);
    if (!list?.length) return null;
    const out = list.map(pair);
    return out.every((g) => g) ? (out as Array<readonly [number, number]>) : null;
  };
  const thisWeek = weekGames(input.week);
  if (!thisWeek) return null;
  const future: Array<readonly [number, number]> = [];
  for (let w = input.week + 1; w <= input.regularSeasonWeeks; w++) {
    const g = weekGames(w);
    // A remaining week with no fixtures cannot be reasoned about; say nothing rather than guess.
    if (!g) return null;
    future.push(...g);
  }
  return {
    T,
    idOf,
    indexOf,
    score: Int32Array.from(input.teams.map(halfWins)),
    pf: Float64Array.from(input.teams.map((t) => t.pointsFor)),
    thisWeek,
    future,
    futureWeeks: input.regularSeasonWeeks - input.week,
  };
}

/** A DNF over "rival does not pass X" literals: each term is a set of rival indices. Empty list = false; [[]] = true. */
type Dnf = number[][];

const subset = (a: readonly number[], b: readonly number[]) => a.every((v) => b.includes(v));

/**
 * Every team's clinch picture for one target.
 *
 * Returns nothing for a week that is not regular season, or when the fixtures
 * for any remaining week are missing.
 */
export function clinchScenarios(input: ClinchInput, target: ClinchTarget): TeamClinch[] {
  const spots = target === "playoffs" ? input.playoffTeams : input.byes;
  if (spots <= 0 || input.week > input.regularSeasonWeeks) return [];
  const p = prepare(input);
  if (!p) return [];
  const { T, score, pf, thisWeek, future, futureWeeks } = p;
  // A team misses the cut when `spots` others finish ahead of it.
  const R1 = marginFor(input.margins, 1);
  const Ball = marginFor(input.margins, futureWeeks + 1);
  const G = thisWeek.length;

  const out: TeamClinch[] = [];
  for (let x = 0; x < T; x++) {
    // ---- already clinched: this week is just another remaining week.
    const passAll = Array.from({ length: T }, (_, y) => y !== x && pf[x] - pf[y] < Ball);
    if (!eliminable(x, score, [...thisWeek, ...future], passAll, spots)) {
      out.push({ rosterId: p.idOf[x], target, clinched: true, scenarios: [] });
      continue;
    }

    // ---- points for, against each rival y: does y finish above X when level on wins?
    //
    // SETTLED ONLY BY A GAP NOTHING LEFT CAN CLOSE. A lead of `Ball` or more —
    // the largest possible swing over every week still to play, this one included —
    // means y never passes. That is the one points-for fact allowed to decide
    // a clinch before the final week.
    //
    // OTHERWISE, BEFORE THE FINAL WEEK, y IS ASSUMED TO PASS. A margin this week
    // can be undone next week, so "X outscores y by 40" is no clinch however
    // big the 40 — only wins and losses are. Points conditions appear only in
    // the FINAL week, where nothing comes after: not-pass(y) ⟺ s_y − s_x ≤ c[y],
    // with X needing to outscore y by more than any possible week (below −R1)
    // not counted on.
    const finalWeek = futureWeeks === 0;
    const c = new Float64Array(T);
    const forced: Array<boolean | null> = []; // true = y passes on a tie, false = never, null = depends on this week
    for (let y = 0; y < T; y++) {
      c[y] = pf[x] - pf[y];
      forced[y] =
        y === x ? false : pf[x] - pf[y] >= Ball ? false : !finalWeek ? true : c[y] < -R1 ? true : null;
    }

    // ---- per outcome: the DNF of points conditions under which X is safe.
    const conds: Dnf[] = [];
    for (let mask = 0; mask < 1 << G; mask++) {
      const s = Int32Array.from(score);
      for (let g = 0; g < G; g++) s[(mask >> g) & 1 ? thisWeek[g][1] : thisWeek[g][0]] += 2;
      const dnf = outcomeDnf(x, s, future, forced, spots, T);
      // RESOLVE X's OWN GAME. Against the opponent, the result already says who
      // outscored whom: a win makes "does not outscore X by c ≥ 0" true, and a
      // loss makes "X outscores them" impossible. Left in, the second prints
      // scenarios that cannot happen.
      const g = thisWeek.findIndex(([a, b]) => a === x || b === x);
      if (g < 0) {
        conds.push(dnf);
        continue;
      }
      const [a, b] = thisWeek[g];
      const o = a === x ? b : a;
      const won = ((mask >> g) & 1 ? b : a) === x;
      const resolved = dnf
        .filter((t) => won || !t.includes(o) || c[o] > 0)
        .map((t) => (won && c[o] >= 0 ? t.filter((y) => y !== o) : t));
      conds.push(resolved.filter((t, i) => !resolved.some((u, j) => j !== i && subset(u, t) && (u.length < t.length || j < i))));
    }
    if (conds.every((d) => d.length === 0)) {
      out.push({ rosterId: p.idOf[x], target, clinched: false, scenarios: [] });
      continue;
    }

    const folded = foldScenarios(conds, G);
    // Safe under every result: clinched already, however the bounds were reached.
    if (folded.some((f) => f.term.length === 0 && f.cube.every((v) => v == null))) {
      out.push({ rosterId: p.idOf[x], target, clinched: true, scenarios: [] });
      continue;
    }
    const scenarios = folded.map(({ cube, term }) =>
      tidy(
        {
          games: cube.flatMap((v, g) => {
            if (v == null) return [];
            const [a, b] = thisWeek[g];
            const winner = v === 0 ? a : b;
            const loser = v === 0 ? b : a;
            // X's own game from X's side. Anyone else's from the CONTENDER's —
            // the side closer to X in the table, then the better record — so it
            // reads "Brendon loses", not "Josh wins".
            const dw = Math.abs(score[winner] - score[x]);
            const dl = Math.abs(score[loser] - score[x]);
            const side =
              a === x || b === x ? x : dw < dl ? winner : dl < dw ? loser : score[winner] >= score[loser] ? winner : loser;
            return [{ rosterId: p.idOf[side], result: side === winner ? ("win" as const) : ("loss" as const) }];
          }),
          margins: term.map((y) => ({ team: p.idOf[x], rival: p.idOf[y], by: Math.round(c[y] * 100) / 100 })),
        },
        thisWeek.map(([a, b]) => [p.idOf[a], p.idOf[b]] as const),
      ),
    );
    out.push({ rosterId: p.idOf[x], target, clinched: false, scenarios });
  }
  return out;
}

/**
 * Drop what a head-to-head margin already says. When the two teams in a
 * margin play EACH OTHER this week, "X outscores Y by 40+" is "X beats Y by
 * 40+" and the separate "X wins" is redundant; "X wins" likewise makes "Y does
 * not outscore X by more than 10" redundant. `headToHead` lets the page say
 * "beats" rather than "outscores".
 */
function tidy(sc: Scenario, games: ReadonlyArray<readonly [number, number]>): Scenario {
  const plays = (a: number, b: number) => games.some(([p, q]) => (p === a && q === b) || (p === b && q === a));
  const result = (id: number) => {
    const g = sc.games.find((c) => c.rosterId === id || plays(c.rosterId, id));
    if (!g) return null;
    return g.rosterId === id ? g.result : g.result === "win" ? "loss" : "win";
  };
  let gamesOut = sc.games;
  const margins: MarginClause[] = [];
  for (const m of sc.margins) {
    if (!plays(m.team, m.rival)) {
      margins.push(m);
      continue;
    }
    const r = result(m.team);
    // X wins already means the rival did not outscore it at all.
    if (r === "win" && m.by >= 0) continue;
    // A margin X must WIN by already says X wins.
    if (m.by < 0) gamesOut = gamesOut.filter((c) => !(c.rosterId === m.team || c.rosterId === m.rival));
    margins.push({ ...m, headToHead: true });
  }
  return { games: gamesOut, margins };
}

/** For one set of this week's results: the points conditions that keep X safe. */
function outcomeDnf(
  x: number,
  s: Int32Array,
  future: ReadonlyArray<readonly [number, number]>,
  forced: ReadonlyArray<boolean | null>,
  spots: number,
  T: number,
): Dnf {
  // An undecided rival nobody is conditioning on is assumed to pass — the worst case.
  const passes = (notPass: ReadonlySet<number>) =>
    Array.from({ length: T }, (_, y) => y !== x && (forced[y] ?? !notPass.has(y)));
  // ONLY A RIVAL THAT CAN END EXACTLY LEVEL WITH X gets a condition. X's worst
  // final is s[x] (it loses everything after this week); a rival certainly
  // past that, or unable to reach it, is decided by wins alone.
  const gamesLeft = new Int32Array(T);
  const vsX = new Int32Array(T);
  for (const [a, b] of future) {
    gamesLeft[a]++;
    gamesLeft[b]++;
    if (a === x) vsX[b]++;
    if (b === x) vsX[a]++;
  }
  const open = forced.flatMap((f, y) =>
    f === null && s[y] + 2 * vsX[y] <= s[x] && s[y] + 2 * gamesLeft[y] >= s[x] ? [y] : [],
  );
  // Best case for X — nobody uncertain passes. Unsafe even then: no clinch here.
  if (eliminable(x, s, future, passes(new Set(open)), spots)) return [];
  // Worst case — everybody uncertain passes. Safe even then: clinched outright.
  if (!eliminable(x, s, future, passes(new Set()), spots)) return [[]];
  const relevant = open;
  const terms: Dnf = [];
  const n = relevant.length;
  const sets: number[][] = [];
  for (let m = 1; m < 1 << n; m++) sets.push(relevant.filter((_, i) => (m >> i) & 1));
  sets.sort((a, b) => a.length - b.length);
  for (const set of sets) {
    if (terms.some((t) => subset(t, set))) continue;
    // Rivals in `set` are held back; every other open rival is allowed to pass.
    const held = new Set(set);
    if (!eliminable(x, s, future, passes(held), spots)) terms.push(set);
  }
  return terms;
}

interface Folded {
  /** Per game: 0 = first side wins, 1 = second side wins, null = either. */
  cube: Array<0 | 1 | null>;
  term: number[];
}

/**
 * The shortest list of (game results, points conditions) clauses whose OR
 * equals the per-outcome answers exactly. Greedy set cover over prime cubes —
 * not guaranteed minimal, but exact, and small at these sizes.
 */
function foldScenarios(conds: readonly Dnf[], G: number): Folded[] {
  const terms: number[][] = [[]];
  for (const d of conds) for (const t of d) if (!terms.some((u) => u.length === t.length && subset(u, t))) terms.push(t);
  // Does term t imply outcome m's condition?
  const implies = (m: number, t: readonly number[]) => conds[m].some((tau) => subset(tau, t));

  const cubes: Array<Array<0 | 1 | null>> = [];
  const build = (g: number, acc: Array<0 | 1 | null>) => {
    if (g === G) return void cubes.push(acc.slice());
    for (const v of [null, 0, 1] as const) {
      acc[g] = v;
      build(g + 1, acc);
    }
  };
  build(0, new Array(G).fill(null));
  const members = (cube: ReadonlyArray<0 | 1 | null>) => {
    const list: number[] = [];
    for (let m = 0; m < 1 << G; m++) if (cube.every((v, g) => v == null || ((m >> g) & 1) === v)) list.push(m);
    return list;
  };
  const cubeMembers = cubes.map(members);
  const code = (cube: ReadonlyArray<0 | 1 | null>) => cube.reduce<number>((n, v, g) => n + (v ?? 2) * 3 ** g, 0);
  const at = new Map(cubes.map((cube, i) => [code(cube), i]));

  const candidates: Array<{ cube: Array<0 | 1 | null>; term: number[]; mem: number[]; cost: number }> = [];
  for (const term of terms) {
    const ok = cubes.map((_, i) => cubeMembers[i].every((m) => implies(m, term)));
    cubes.forEach((cube, i) => {
      if (!ok[i]) return;
      // Prime: freeing any fixed game breaks it.
      const prime = cube.every((v, g) => {
        if (v == null) return true;
        const wider = cube.slice();
        wider[g] = null;
        return !ok[at.get(code(wider))!];
      });
      if (!prime) return;
      // Term-minimal: no smaller term covers the same cube.
      if (terms.some((u) => u.length < term.length && subset(u, term) && cubeMembers[i].every((m) => implies(m, u)))) return;
      candidates.push({ cube, term, mem: cubeMembers[i], cost: cube.filter((v) => v != null).length + term.length });
    });
  }

  // Targets: every (outcome, minimal term) that must be represented.
  const targets: Array<{ m: number; tau: number[] }> = [];
  conds.forEach((d, m) => d.forEach((tau) => targets.push({ m, tau })));
  const covers = (c: (typeof candidates)[number], t: (typeof targets)[number]) =>
    c.mem.includes(t.m) && subset(c.term, t.tau);
  const open = new Set(targets.map((_, i) => i));
  const chosen: Folded[] = [];
  while (open.size) {
    let best: (typeof candidates)[number] | null = null;
    let bestGain = 0;
    for (const c of candidates) {
      let gain = 0;
      for (const i of open) if (covers(c, targets[i])) gain++;
      if (gain > bestGain || (gain === bestGain && gain > 0 && best && c.cost < best.cost)) {
        best = c;
        bestGain = gain;
      }
    }
    if (!best) break;
    for (const i of [...open]) if (covers(best, targets[i])) open.delete(i);
    chosen.push({ cube: best.cube, term: best.term });
  }
  return chosen.sort(
    (a, b) => a.cube.filter((v) => v != null).length + a.term.length - (b.cube.filter((v) => v != null).length + b.term.length),
  );
}

/**
 * Ground truth for testing: is X safe for one concrete line of this week's
 * scores, checking every remaining game outright rather than the worst case?
 * Exponential — only for verification, never for the page.
 */
export function bruteForceSafe(
  input: ClinchInput,
  target: ClinchTarget,
  rosterId: number,
  weekScores: ReadonlyMap<number, number>,
): boolean | null {
  const spots = target === "playoffs" ? input.playoffTeams : input.byes;
  const p = prepare(input);
  if (!p) return null;
  const x = p.indexOf.get(rosterId)!;
  const s = Int32Array.from(p.score);
  const pfNow = Float64Array.from(p.pf);
  for (const [a, b] of p.thisWeek) {
    const sa = weekScores.get(p.idOf[a]) ?? 0;
    const sb = weekScores.get(p.idOf[b]) ?? 0;
    if (sa === sb) {
      s[a]++;
      s[b]++;
    } else s[sa > sb ? a : b] += 2;
    pfNow[a] += sa;
    pfNow[b] += sb;
  }
  const Ball = marginFor(input.margins, p.futureWeeks + 1);
  // Can y finish above X on points? The rules the scenarios use: a gap of
  // `Ball` or more is settled; otherwise, before the final week y can always
  // pass, and in the final week this week's scores decide it.
  const canPass = Array.from(
    { length: p.T },
    (_, y) =>
      y !== x && p.pf[x] - p.pf[y] < Ball && (p.futureWeeks > 0 || pfNow[x] - pfNow[y] < 0),
  );
  const F = p.future.length;
  for (let m = 0; m < 1 << F; m++) {
    const f = Int32Array.from(s);
    for (let g = 0; g < F; g++) f[(m >> g) & 1 ? p.future[g][1] : p.future[g][0]] += 2;
    let ahead = 0;
    for (let y = 0; y < p.T; y++) {
      if (y === x) continue;
      if (f[y] > f[x] || (f[y] === f[x] && canPass[y])) ahead++;
    }
    if (ahead >= spots) return false;
  }
  return true;
}

/** Evaluate folded scenarios against one concrete line of this week's scores. */
export function scenariosHold(scenarios: readonly Scenario[], weekScores: ReadonlyMap<number, number>, opponents: ReadonlyMap<number, number>): boolean {
  return scenarios.some(
    (sc) =>
      sc.games.every((g) => {
        const mine = weekScores.get(g.rosterId) ?? 0;
        const theirs = weekScores.get(opponents.get(g.rosterId)!) ?? 0;
        return g.result === "win" ? mine > theirs : mine < theirs;
      }) &&
      sc.margins.every((mc) => (weekScores.get(mc.rival) ?? 0) - (weekScores.get(mc.team) ?? 0) <= mc.by),
  );
}

// ======================================================= how likely each one is

/** Simulated weeks behind every clinch percentage. */
export const CLINCH_SIMS = 20000;
const CLINCH_SEED = 20261208;

/** One team's score this week as a normal distribution; `sd` 0 is a final score. */
export interface WeekDist {
  mean: number;
  sd: number;
}

export interface ClinchOdds {
  /** Chance at least one of the team's scenarios happens: the chance it clinches this week. */
  clinch: number;
  /** Per scenario, in the order given: the chance ALL of its conditions happen together. */
  scenarios: number[];
}

/**
 * How likely each team is to clinch this week, and each of its scenarios.
 *
 * ONE SET OF SIMULATED WEEKS FOR EVERYTHING, which is what keeps the
 * probabilities honest when the conditions are not independent. "Jake wins
 * and Lindsey wins and Jake outscores Lindsey by 50" is not the product of
 * three chances: the margin is far likelier given Jake won, and the scenarios
 * of one team usually share games, so its total is not their sum either.
 * Every team's score is drawn once per simulated week and every condition is
 * read off the same draw, so all of that falls out of counting.
 *
 * THE DISTRIBUTIONS ARE THE SEASON ODDS', for the same week: each team's live
 * distribution once games are on, its pregame optimum before (see
 * `clinchWeekDists`). A finished game is an `sd` of 0, so it simply holds.
 *
 * THE DRAWS ARE SEEDED AND REUSED. Team i's k-th draw is the same standard
 * normal on every call, so as live scores move the percentages slide rather
 * than re-rolling noise every minute.
 *
 * NEVER A FALSE CERTAINTY. A scenario resting on any score still in play
 * that happened in none of the draws is reported at half a draw rather than 0,
 * and one that happened in all of them half a draw short of 1, so `pctWhole`
 * prints "<1%" and ">99%". Exact 0 and 1 are kept for scenarios decided by
 * final scores alone.
 *
 * A tied game counts for neither side, as it does in the scenarios themselves.
 * Returns null when a team in this week's games has no distribution yet.
 */
export function clinchOdds(
  results: readonly TeamClinch[],
  pairs: ReadonlyArray<readonly [number, number]>,
  dists: ReadonlyMap<number, WeekDist>,
  sims = CLINCH_SIMS,
): Map<number, ClinchOdds> | null {
  const ids = [...new Set(pairs.flat())];
  if (!ids.length || ids.some((id) => !dists.has(id))) return null;
  const at = new Map(ids.map((id, i) => [id, i]));
  const opp = new Map<number, number>();
  for (const [a, b] of pairs) {
    opp.set(a, b);
    opp.set(b, a);
  }
  const mean = Float64Array.from(ids, (id) => dists.get(id)!.mean);
  const sd = Float64Array.from(ids, (id) => Math.max(0, dists.get(id)!.sd));
  const z = standardDraws(ids.length, sims);

  // Each scenario compiled to index checks once, not looked up per draw.
  type Compiled = { games: Array<[number, number, boolean]>; margins: Array<[number, number, number]>; random: boolean };
  const compile = (sc: Scenario): Compiled | null => {
    const games: Compiled["games"] = [];
    const margins: Compiled["margins"] = [];
    for (const g of sc.games) {
      const i = at.get(g.rosterId);
      const j = at.get(opp.get(g.rosterId) ?? -1);
      if (i == null || j == null) return null;
      games.push([i, j, g.result === "win"]);
    }
    for (const m of sc.margins) {
      const i = at.get(m.team);
      const j = at.get(m.rival);
      if (i == null || j == null) return null;
      margins.push([i, j, m.by]);
    }
    const involved = [...games.flatMap(([i, j]) => [i, j]), ...margins.flatMap(([i, j]) => [i, j])];
    return { games, margins, random: involved.some((i) => sd[i] > 0) };
  };
  const teams = results
    .filter((t) => t.scenarios.length > 0)
    .map((t) => ({ t, compiled: t.scenarios.map(compile) }));
  if (teams.some(({ compiled }) => compiled.some((c) => c == null))) return null;

  const hits = teams.map(({ compiled }) => new Int32Array(compiled.length));
  const any = new Int32Array(teams.length);
  const score = new Float64Array(ids.length);
  for (let k = 0; k < sims; k++) {
    for (let i = 0; i < ids.length; i++) score[i] = mean[i] + sd[i] * z[i * sims + k];
    teams.forEach(({ compiled }, ti) => {
      let hit = false;
      compiled.forEach((c, si) => {
        const ok =
          c!.games.every(([i, j, win]) => (win ? score[i] > score[j] : score[i] < score[j])) &&
          c!.margins.every(([i, j, by]) => score[j] - score[i] <= by);
        if (ok) {
          hits[ti][si]++;
          hit = true;
        }
      });
      if (hit) any[ti]++;
    });
  }

  const share = (n: number, random: boolean) =>
    !random ? n / sims : n === 0 ? 0.5 / sims : n === sims ? 1 - 0.5 / sims : n / sims;
  const out = new Map<number, ClinchOdds>();
  teams.forEach(({ t, compiled }, ti) => {
    // ONE SETTLED SCENARIO SETTLES THE TEAM. A scenario on final scores alone
    // that holds is a clinch, whatever the team's other scenarios still hang
    // on — "a win, OR a loss and a Jake loss" is 100% once the win is in, even
    // with Jake's game still going. Asking whether ANY scenario was random
    // capped exactly that case at ">99%".
    const settled = compiled.some((c, si) => !c!.random && hits[ti][si] === sims);
    out.set(t.rosterId, {
      clinch: settled ? 1 : share(any[ti], compiled.some((c) => c!.random)),
      scenarios: compiled.map((c, si) => share(hits[ti][si], c!.random)),
    });
  });
  return out;
}

/** `teams` x `sims` standard normals, team-major, seeded and cached. */
let drawCache: { teams: number; sims: number; z: Float64Array } | null = null;
function standardDraws(teams: number, sims: number): Float64Array {
  if (drawCache && drawCache.teams >= teams && drawCache.sims === sims) return drawCache.z;
  let a = CLINCH_SEED >>> 0;
  const rand = () => {
    // mulberry32
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const z = new Float64Array(teams * sims);
  for (let i = 0; i < z.length; i += 2) {
    // Box–Muller, both halves used.
    const u = Math.max(rand(), 1e-12);
    const v = rand();
    const r = Math.sqrt(-2 * Math.log(u));
    z[i] = r * Math.cos(2 * Math.PI * v);
    if (i + 1 < z.length) z[i + 1] = r * Math.sin(2 * Math.PI * v);
  }
  drawCache = { teams, sims, z };
  return z;
}
