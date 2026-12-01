/**
 * The season-odds HISTORY: how the playoff, bye, title and last-place odds
 * moved over a season, recorded by `scripts/odds.ts` and drawn by
 * `components/odds-history.tsx`.
 *
 * ONE FILE FOR BOTH ENDS — the format, the sampling cadence, the storage rule
 * and the time axis — and dependency-free, so the recorder runs it under plain
 * `node` and the chart ships it to the browser. The rules are written down once
 * because the chart's honesty depends on them: it draws a STEP line, which is
 * only truthful if the recorder kept a point every time a figure moved by more
 * than the deadband.
 *
 * WHERE IT LIVES: an orphan branch, `odds-history`, written by
 * `.github/workflows/odds.yml` and read in the browser straight off
 * `raw.githubusercontent.com` (gzipped, `access-control-allow-origin: *`,
 * cached five minutes). Not `main`: a Sunday writes every few minutes, and that
 * cadence on the branch every deploy and archive run commits to would bury the
 * real history and race the archive job's push.
 *
 * ```
 * <slug>/index.json              { seasons: [2026] }
 * <slug>/<season>/index.json     teams, weeks, live windows, a thinned season series
 * <slug>/<season>/w<NN>.json     every stored point of one week
 * ```
 *
 * The season series is thinned so the season view is one small request; a week
 * is fetched at full resolution only when somebody zooms into it.
 */

/** What is recorded, per team. "Title if in" is derived, never stored — see `titleIfIn`. */
export const ODDS_METRICS = ["playoffs", "bye", "champion", "lastPlace"] as const;
export type OddsMetric = (typeof ODDS_METRICS)[number];

/** Odds are stored as integers in TENTHS OF A PERCENT, 0..1000: compact, and finer than anything drawn. */
export const ODDS_SCALE = 1000;

export const ODDS_BRANCH = "odds-history";
export const FORMAT_VERSION = 1;

export interface OddsTeam {
  rosterId: number;
  /** Primary owner slug — the team's key everywhere else on the site. */
  owner: string;
  /** Everyone credited with the team, primary first. */
  owners: string[];
}

/**
 * One stored moment: `[unixSeconds, ...values]`, values METRIC-MAJOR — every
 * team's playoffs, then every team's bye, and so on, in `teams` order. A flat
 * array of integers is the smallest JSON that is still plain JSON.
 */
export type OddsPoint = number[];

export interface OddsWeekFile {
  v: number;
  season: number;
  /** The league week this stretch led up to: from the previous week's last game to this one's. */
  week: number;
  teams: OddsTeam[];
  points: OddsPoint[];
}

/**
 * A stretch when the league's own starters were on the field — the only time
 * the odds can move minute to minute. Unix seconds, `[kickoff, last seen live]`.
 */
export type LiveWindow = [number, number];

export interface OddsSeasonIndex {
  v: number;
  season: number;
  teams: OddsTeam[];
  metrics: OddsMetric[];
  /** When the recorder last LOOKED, which is later than the last point whenever nothing moved. */
  checkedAt: number;
  weeks: Array<{ week: number; from: number; to: number; points: number }>;
  windows: LiveWindow[];
  /** The whole season, thinned to `SEASON_DEADBAND`. */
  points: OddsPoint[];
}

export interface OddsLeagueIndex {
  seasons: number[];
}

// --------------------------------------------------------------- cadence

/**
 * How often to sample, in minutes — from how much of THIS LEAGUE'S football is
 * being played right now.
 *
 * `activity` is the number of the league's starters whose NFL game is in
 * progress. ABOUT ONE SAMPLE PER 20 STARTER-MINUTES, clamped to 1–10: a Sunday
 * 1pm slate with forty starters on the field samples every minute, a Thursday
 * game carrying three samples every seven, and a Saturday game nobody in the
 * league started does not wake the recorder at all. Nothing here knows which
 * days the NFL plays on — Wednesday, Friday and Saturday games cost nothing
 * extra to support, because the schedule is read, not assumed.
 *
 * QUIET TIME IS HOURLY. Waivers, trades, injuries and projection updates move
 * the odds between games, so the recorder keeps looking; the deadband decides
 * whether a look becomes a point. Null means quiet.
 */
export function sampleIntervalMinutes(activity: number): number {
  if (activity <= 0) return QUIET_INTERVAL_MINUTES;
  return Math.min(10, Math.max(1, Math.round(20 / activity)));
}
export const QUIET_INTERVAL_MINUTES = 60;

/**
 * THE DEADBAND, in stored units (tenths of a percent). A sample becomes a point
 * only when some team's figure has moved at least this far from the last
 * point — so granularity follows information, not the clock: a Thursday game
 * that moves little stores little, a Sunday afternoon stores a lot.
 *
 * Tighter while games are on (0.5pp), when movement is the story, than between
 * them (1pp), when a stored point is usually a trade or an injury.
 */
export const LIVE_DEADBAND = 5;
export const QUIET_DEADBAND = 10;
/** The season view's thinning: 2pp, still a faithful step line at season scale. */
export const SEASON_DEADBAND = 20;
/**
 * The season series' size budget. Past this the deadband WIDENS — 2pp, 3, 5, 8 —
 * rather than points being dropped by time: a wider band keeps the step line's
 * guarantee, only coarser, and at season scale a pixel already spans minutes.
 * About 130KB of JSON, ~35KB gzipped.
 */
export const SEASON_MAX_POINTS = 800;

/** The season view's series: thinned at the narrowest deadband that fits the budget. */
export function thinSeason(points: readonly OddsPoint[]): OddsPoint[] {
  let out = thin(points, SEASON_DEADBAND);
  for (const band of [30, 50, 80, 120]) {
    if (out.length <= SEASON_MAX_POINTS) break;
    out = thin(points, band);
  }
  return out;
}

/** A point at least this often whatever happens, so a flat week still reads as recorded rather than missing. */
export const HEARTBEAT_SECONDS = 12 * 3600;

/** The largest move between two points, across every team and metric. */
export function maxMove(a: OddsPoint, b: OddsPoint): number {
  let max = 0;
  for (let i = 1; i < Math.max(a.length, b.length); i++) {
    const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
    if (d > max) max = d;
  }
  return max;
}

/** Should this sample be stored, given the last stored point? */
export function shouldStore(
  sample: OddsPoint,
  last: OddsPoint | null,
  opts: { live: boolean; newWeek: boolean; force?: boolean },
): boolean {
  if (!last || opts.newWeek || opts.force) return true;
  if (sample[0] - last[0] >= HEARTBEAT_SECONDS) return true;
  return maxMove(sample, last) >= (opts.live ? LIVE_DEADBAND : QUIET_DEADBAND);
}

/**
 * Thin a series to a coarser deadband. Valid ON A STEP SERIES: every dropped
 * point was within `deadband` of the kept point before it, so the step line
 * drawn from the survivors is never further than that from the truth. The last
 * point always survives, so the line ends on the current figure.
 */
export function thin(points: readonly OddsPoint[], deadband: number): OddsPoint[] {
  const out: OddsPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const last = out[out.length - 1];
    if (!last || i === points.length - 1 || maxMove(p, last) >= deadband) out.push(p);
  }
  return out;
}

// ------------------------------------------------------------- encoding

/** Odds as fractions, keyed by roster id, to a stored point. */
export function encodePoint(
  t: number,
  teams: readonly OddsTeam[],
  odds: ReadonlyMap<number, Record<OddsMetric, number>> | Record<number, Record<OddsMetric, number>>,
): OddsPoint {
  const get = (r: number) =>
    odds instanceof Map ? odds.get(r) : (odds as Record<number, Record<OddsMetric, number>>)[r];
  const out: OddsPoint = [Math.round(t)];
  for (const m of ODDS_METRICS) {
    for (const team of teams) {
      const v = get(team.rosterId)?.[m];
      out.push(v == null ? -1 : toStored(v));
    }
  }
  return out;
}

/**
 * A fraction to tenths of a percent, NEVER ROUNDED ONTO AN ENDPOINT. Only an
 * exact 0 or 1 is stored as 0 or 1000: a simulated 99.97% rounds to 1000 and
 * would read back as a lock, and 0.01% would read back as impossible — the
 * false certainty `fmt.pct` refuses to print. Those clamp to 999 and 1, so the
 * chart shows 99.9% and 0.1% instead.
 */
export function toStored(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return ODDS_SCALE;
  return Math.min(ODDS_SCALE - 1, Math.max(1, Math.round(v * ODDS_SCALE)));
}

/** One team's figure at a point, as a fraction — null where it was not recorded. */
export function valueAt(p: OddsPoint, metric: OddsMetric, team: number, teamCount: number): number | null {
  const raw = p[1 + ODDS_METRICS.indexOf(metric) * teamCount + team];
  return raw == null || raw < 0 ? null : raw / ODDS_SCALE;
}

/**
 * Title if in: the title odds over the playoff odds. Null below a 2% playoff
 * chance, where two rounded tenths of a percent divide into noise — 0.1 / 0.3
 * is not "33%", it is "nobody knows".
 */
export function titleIfIn(p: OddsPoint, team: number, teamCount: number): number | null {
  const playoffs = valueAt(p, "playoffs", team, teamCount);
  const champion = valueAt(p, "champion", team, teamCount);
  if (playoffs == null || champion == null || playoffs < 0.02) return null;
  return Math.min(1, champion / playoffs);
}

/** Week file name: zero-padded so a directory listing sorts. */
export const weekFile = (week: number): string => `w${String(week).padStart(2, "0")}.json`;

// ---------------------------------------------------------------- the axis

/**
 * GAME TIME, the way a stock chart skips nights and weekends.
 *
 * A week is about eighteen hours of football and a hundred and fifty of
 * nothing, and on a calendar axis the Sunday that decided a season gets a
 * sliver while Tuesday gets the width. So live windows run at full speed and
 * quiet time at `quietRate` of it — compressed, not removed, because waivers
 * and trades happen there and a step in the line has to sit somewhere.
 *
 * Piecewise linear and monotone, so the inverse exists and the crosshair can
 * turn a pointer position back into a moment.
 */
export interface TimeAxis {
  /** Unix seconds -> 0..1 */
  x: (t: number) => number;
  /** 0..1 -> unix seconds */
  t: (x: number) => number;
}

export function gameTimeAxis(
  windows: readonly LiveWindow[],
  from: number,
  to: number,
  quietRate: number,
): TimeAxis {
  // Breakpoints where the speed changes, each with its cumulative "game time".
  const live = windows
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as const)
    .filter(([a, b]) => b > a)
    .sort((p, q) => p[0] - q[0]);
  const knots: Array<{ t: number; g: number }> = [{ t: from, g: 0 }];
  let g = 0;
  let cursor = from;
  for (const [a0, b] of live) {
    const a = Math.max(a0, cursor);
    if (b <= a) continue;
    g += (a - cursor) * quietRate;
    knots.push({ t: a, g });
    g += b - a;
    knots.push({ t: b, g });
    cursor = b;
  }
  g += Math.max(0, to - cursor) * quietRate;
  knots.push({ t: Math.max(to, cursor), g });
  const total = g || 1;

  const lerp = (v: number, key: "t" | "g", out: "t" | "g"): number => {
    if (v <= knots[0][key]) return knots[0][out];
    for (let i = 1; i < knots.length; i++) {
      const k0 = knots[i - 1];
      const k1 = knots[i];
      if (v <= k1[key]) {
        const span = k1[key] - k0[key];
        return span > 0 ? k0[out] + ((v - k0[key]) / span) * (k1[out] - k0[out]) : k1[out];
      }
    }
    return knots[knots.length - 1][out];
  };
  return {
    x: (t) => lerp(t, "t", "g") / total,
    t: (x) => lerp(x * total, "g", "t"),
  };
}

/** Quiet time runs at this fraction of live time: a week's quiet stretch takes about a third of its width. */
export const QUIET_RATE = 1 / 16;

// ------------------------------------------------------------------ where

/**
 * Where the browser reads the branch from. `NEXT_PUBLIC_ODDS_BASE` overrides it
 * — a local directory under `public/` while developing the chart against a
 * recorder run that was never pushed.
 */
export function oddsBaseUrl(): string {
  const override = process.env.NEXT_PUBLIC_ODDS_BASE;
  if (override) return override.replace(/\/$/, "");
  const repo = process.env.NEXT_PUBLIC_REPO || "brendon-ng/FantasyFootball";
  return `https://raw.githubusercontent.com/${repo}/${ODDS_BRANCH}`;
}
