/**
 * Records the season odds over time — see `lib/odds-history.ts` for the format
 * and the rules, and `.github/workflows/odds.yml` for when this runs.
 *
 *   node scripts/odds.ts record --out=.odds-history [--push] [--hold] [--max-minutes=340] [--league=<slug>]
 *   LEAGUE=<slug> node scripts/odds.ts sample
 *
 * `record` is the watcher. It reads the NFL's clock once a minute, decides per
 * league whether a sample is due, and stays alive only while football that
 * matters is being played or is about to be; otherwise it takes whatever quiet
 * samples are due and exits, and the next cron run picks up.
 *
 * `--hold` keeps it alive through the quiet stretches too, until
 * `--max-minutes`, for as long as some league has a season to record. The
 * workflow runs it that way and then starts its own successor, because GitHub
 * runs a 15-minute cron so rarely that "the next cron run picks up" turned out
 * to mean hours, and a kickoff missed is a window that cannot be recorded
 * afterwards. Quiet, it polls the NFL clock every five minutes rather than
 * every one.
 *
 * `sample` computes ONE league's odds and prints them as JSON. It is always a
 * CHILD PROCESS, for two reasons:
 *
 * - FRESH MODULE STATE. The live providers cache their fetches on the module
 *   for the life of a page — right in a browser, fatal in a process that runs
 *   all Sunday, which would read 1pm's game clock at 8pm. A new process per
 *   sample starts with empty caches; the slow inputs that genuinely do not move
 *   minute to minute (rest-of-season projections, fixtures, the player pool)
 *   are cached on DISK instead, with a TTL, so a once-a-minute sample re-fetches
 *   only what moves.
 * - ONE LEAGUE PER PROCESS. `lib/data.ts` resolves `LEAGUE` once at import, and
 *   a thrown error in one league cannot stop another — the same isolation
 *   archive.yml relies on.
 *
 * THE SAME NUMBERS AS THE STANDINGS. `sample` runs `lib/season-odds-core.ts`,
 * the core `useSeasonOdds` runs in the browser, on the same provider calls —
 * so a point on the chart is what the home page's columns said at that moment.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FORMAT_VERSION,
  ODDS_METRICS,
  encodePoint,
  sampleIntervalMinutes,
  shouldStore,
  thinSeason,
  weekFile,
  type LiveWindow,
  type OddsLeagueIndex,
  type OddsPoint,
  type OddsSeasonIndex,
  type OddsTeam,
  type OddsWeekFile,
} from "../lib/odds-history.ts";

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SCRIPT), "..");

const arg = (name: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const flag = (name: string): boolean => process.argv.includes(`--${name}`);
const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(11, 19), ...a);
const now = () => Math.floor(Date.now() / 1000);

// ===================================================================== sample

interface SampleOk {
  status: "ok";
  season: number;
  /** The week this stretch leads up to — the live week, else the next to be played. */
  week: number;
  t: number;
  teams: OddsTeam[];
  odds: Record<number, Record<string, number>>;
  /** NFL team -> how many of the league's starters this week play for it. */
  starterTeams: Record<string, number>;
}
type SampleResult = SampleOk | { status: "idle"; reason: string };

/** A JSON file cache with a TTL, for the inputs that do not move minute to minute. Nulls are never cached. */
async function cached<T>(key: string, ttlMinutes: number, fetcher: () => Promise<T | null>): Promise<T | null> {
  const dir = process.env.ODDS_CACHE_DIR ?? join(tmpdir(), "ff-odds-cache", process.env.LEAGUE ?? "x");
  const path = join(dir, `${key.replace(/[^a-z0-9.-]+/gi, "_")}.json`);
  if (existsSync(path) && Date.now() - statSync(path).mtimeMs < ttlMinutes * 60_000) {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
      // Fall through and refetch.
    }
  }
  const value = await fetcher();
  if (value != null) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  }
  return value;
}

async function sample(): Promise<SampleResult> {
  const data = await import("../lib/data.ts");
  const { sleeperProvider, fetchPlayerPool } = await import("../lib/live/sleeper.ts");
  const { espnProvider, fetchTradePool } = await import("../lib/live/espn.ts");
  const { fetchNflClock } = await import("../lib/live/nfl-clock.ts");
  const { liveTotals } = await import("../lib/live/live-totals.ts");
  const { sanitizeProjections } = await import("../lib/projection-sanity.ts");
  const core = await import("../lib/season-odds-core.ts");

  const live = await data.getLiveSeason();
  if (!live || live.unavailable) return { status: "idle", reason: "no live season" };
  const format = data.getSeasonFormat(live.season);
  const rosterPositions = data.getRosterPositions(live.season);
  if (!format || !rosterPositions.length || !live.teams.length) return { status: "idle", reason: "no format" };
  const clock = core.oddsClock(live, format);
  if (!clock.available) return { status: "idle", reason: "nothing left to play" };
  const ref = data.getLeagueRefs()[String(live.season)];
  if (!ref) return { status: "idle", reason: "no league ref" };
  const espn = ref.provider === "espn";
  const provider = espn ? espnProvider : sleeperProvider;
  const season = live.season;
  const weeksKey = clock.projWeeks.join("-");

  // ---- slow inputs, disk-cached
  const espnPool = espn
    ? await cached(`espn-pool-${season}-${weeksKey}`, 60, () => fetchTradePool(ref.id, season, clock.projWeeks))
    : null;
  if (espn && !espnPool) return { status: "idle", reason: "ESPN pool unavailable" };
  const byWeek: Record<number, Record<string, number>> = {};
  if (espn) Object.assign(byWeek, espnPool!.byWeek);
  else {
    const rows = await Promise.all(
      clock.projWeeks.map(async (w) => [
        w,
        await cached(`proj-${season}-${w}`, 60, () => provider.weekProjections(season, w, ref.id)),
      ] as const),
    );
    for (const [w, by] of rows) if (by) byWeek[w] = by;
  }
  const poolWeek = Math.min(clock.firstOpen, format.finalWeek);
  const pool = espn ? null : await cached(`pool-${season}-${poolWeek}`, 360, () => fetchPlayerPool(season, poolWeek));
  if (!espn && !pool) return { status: "idle", reason: "player pool unavailable" };
  const throughWeek = core.gamesThroughWeek(live, format);
  const games =
    (await cached(`games-${season}-${throughWeek}`, 360, async () => {
      const g = await provider.seasonGames(ref.id, season, throughWeek);
      return Object.keys(g).length ? g : null;
    })) ?? {};
  if (!Object.keys(games).length) return { status: "idle", reason: "no fixtures" };

  // ---- the live week, fresh every time — the same gate as `useLiveTotals`
  const inSeason = live.seasonType === "regular" || live.seasonType === "post";
  const scored = live.week > 0 && (live.lastScoredLeg ?? 0) >= live.week;
  let totals = null;
  if (inSeason && live.week > 0 && !scored) {
    const clockBy = await fetchNflClock(season, live.week);
    if (clockBy) {
      const [projById, defBy] = await Promise.all([
        espn
          ? Promise.resolve(null)
          : cached(`proj-${season}-${live.week}`, 60, () => provider.weekProjections(season, live.week, ref.id)),
        provider.defenseProjections?.(season, live.week, ref.id, clockBy) ?? Promise.resolve(null),
      ]);
      totals = liveTotals(live, clockBy, projById, defBy)?.byTeam ?? null;
    }
  }

  // ---- the simulation, exactly as the hook runs it
  const teams = espn ? live.teams.map((t) => ({ ...t, players: espnPool!.rosters[t.rosterId] ?? [] })) : live.teams;
  const players = data.getPlayers();
  const baked: Record<string, { position: string | null }> = {};
  for (const id of live.teams.flatMap((t) => t.players)) {
    const p = players[id];
    if (p) baked[id] = { position: p.position };
  }
  const lookup = core.playerLookup(espnPool?.players, pool, baked);
  const projected = sanitizeProjections(byWeek, lookup.positionOf).byWeek;
  const teamStates = core.teamStatesOf(teams);
  const freeAgents = core.freeAgentsOf(espn ? espnPool!.players : pool, teams);
  const before = core.oddsLineups({
    projWeeks: clock.projWeeks,
    projected,
    teamStates,
    rosterPositions,
    positionsOf: lookup.positionsOf,
    freeAgents,
  });
  const odds = core.seasonOdds({
    season: live,
    teams,
    teamStates,
    clock,
    format,
    before,
    games,
    liveTotals: totals,
    espn,
  });
  if (!odds) return { status: "idle", reason: "simulation returned nothing" };

  // Who the league is starting this week, by NFL team — what the watcher
  // weighs the NFL clock against to decide how often to look.
  const starterTeams: Record<string, number> = {};
  for (const m of live.matchups) {
    for (const side of [m.a, m.b]) {
      for (const p of side.lineup ?? []) {
        if (p.started && p.team) starterTeams[p.team] = (starterTeams[p.team] ?? 0) + 1;
      }
    }
  }

  return {
    status: "ok",
    season,
    week: clock.liveWeek ?? clock.firstOpen,
    t: now(),
    teams: [...live.teams]
      .sort((a, b) => a.rosterId - b.rosterId)
      .map((t) => ({ rosterId: t.rosterId, owner: t.ownerSlug, owners: t.ownerSlugs })),
    odds: Object.fromEntries([...odds].map(([r, o]) => [r, { ...o }])),
    starterTeams,
  };
}

// ===================================================================== the NFL clock

interface NflGame {
  start: number;
  inProgress: boolean;
  done: boolean;
  teams: string[];
}

/**
 * Every NFL game near now, from Sleeper's scores feed — the one source with a
 * real kickoff timestamp (`start_time`, ms). The season schedule the rest of
 * the site reads carries only a date, which cannot say a game starts in ten
 * minutes.
 */
async function nflGames(): Promise<NflGame[] | null> {
  const get = async (url: string) => {
    try {
      const res = await fetch(url);
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const st = (await get("https://api.sleeper.app/v1/state/nfl")) as {
    season?: string;
    week?: number;
    display_week?: number;
  } | null;
  if (!st?.season) return null;
  // The state's week flips early (Monday night, before the game), so look at
  // its neighbours too; deduped by kickoff and teams.
  const weeks = [...new Set([st.week ?? 0, (st.week ?? 0) - 1, st.display_week ?? 0])].filter((w) => w >= 1);
  const out = new Map<string, NflGame>();
  const t = Date.now();
  for (const w of weeks) {
    const raw = await get(`https://api.sleeper.app/scores/nfl/regular/${st.season}/${w}`);
    const games = Array.isArray(raw) ? raw : Object.values(raw ?? {});
    for (const g of games as Array<{
      status?: string;
      start_time?: number;
      metadata?: { home_team?: string; away_team?: string; is_in_progress?: boolean };
    }>) {
      const teams = [g.metadata?.home_team, g.metadata?.away_team].filter((x): x is string => !!x);
      if (!g.start_time || !teams.length) continue;
      const done = g.status === "complete" || g.status === "canceled";
      // The feed can lag kickoff by a minute or two: a game past its start
      // time and not finished is treated as on, for up to four hours.
      const inProgress =
        !done &&
        (g.status === "in_game" || !!g.metadata?.is_in_progress || (g.start_time <= t && t - g.start_time < 4 * 3600_000));
      out.set(`${g.start_time}:${teams.sort().join("-")}`, { start: Math.floor(g.start_time / 1000), inProgress, done, teams });
    }
  }
  return [...out.values()];
}

// ===================================================================== record

/** How long before a kickoff the watcher stays up rather than leaving it to cron. */
const STAY_FOR_KICKOFF_SECONDS = 75 * 60;
/** Two windows this close together are one: a job boundary, not a break in play. */
const WINDOW_JOIN_SECONDS = 15 * 60;
/** Under `--hold` with no football near, how often to look at the NFL clock. */
const QUIET_POLL_SECONDS = 5 * 60;
/** Commit at most this often while live; always on exit. */
const PUSH_EVERY_SECONDS = 5 * 60;

interface LeagueState {
  slug: string;
  season: number | null;
  index: OddsSeasonIndex | null;
  weeks: Map<number, OddsWeekFile>;
  starterTeams: Record<string, number> | null;
  lastSampleAt: number;
  wasActive: boolean;
  /**
   * Whether this league has a season worth staying up for. Only a definitive
   * answer changes it — "no live season" or "nothing left to play" clears it,
   * a recorded sample sets it — so a transient outage does not end a hold.
   */
  live: boolean;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}
function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const next = JSON.stringify(value) + "\n";
  if (existsSync(path) && readFileSync(path, "utf8") === next) return;
  writeFileSync(path, next);
}

function loadSeason(out: string, st: LeagueState, season: number) {
  st.season = season;
  st.index = readJson<OddsSeasonIndex>(join(out, st.slug, String(season), "index.json"));
  st.weeks = new Map();
  for (const w of st.index?.weeks ?? []) {
    const f = readJson<OddsWeekFile>(join(out, st.slug, String(season), weekFile(w.week)));
    if (f) st.weeks.set(w.week, f);
  }
  st.lastSampleAt = st.index?.checkedAt ?? 0;
}

function lastPoint(st: LeagueState): { week: number; point: OddsPoint } | null {
  const weeks = [...st.weeks.keys()].sort((a, b) => b - a);
  for (const w of weeks) {
    const pts = st.weeks.get(w)!.points;
    if (pts.length) return { week: w, point: pts[pts.length - 1] };
  }
  return null;
}

/** Fold a sample into a league's files. Returns whether a point was stored. */
function apply(out: string, st: LeagueState, s: SampleOk, live: boolean, force: boolean): boolean {
  if (st.season !== s.season) loadSeason(out, st, s.season);
  st.index ??= {
    v: FORMAT_VERSION,
    season: s.season,
    teams: s.teams,
    metrics: [...ODDS_METRICS],
    checkedAt: 0,
    weeks: [],
    windows: [],
    points: [],
  };
  const idx = st.index;
  idx.checkedAt = s.t;
  st.lastSampleAt = s.t;
  st.starterTeams = s.starterTeams;

  // Encoded against the index's own team list, so a column never shifts.
  const point = encodePoint(s.t, idx.teams, s.odds as never);
  const last = lastPoint(st);
  const stored = shouldStore(point, last?.point ?? null, { live, newWeek: last?.week !== s.week, force });
  if (stored) {
    const wf = st.weeks.get(s.week) ?? { v: FORMAT_VERSION, season: s.season, week: s.week, teams: idx.teams, points: [] };
    wf.points.push(point);
    st.weeks.set(s.week, wf);
    writeJson(join(out, st.slug, String(s.season), weekFile(s.week)), wf);
  }
  writeIndex(out, st);
  return stored;
}

function writeIndex(out: string, st: LeagueState) {
  const idx = st.index!;
  const weeks = [...st.weeks.values()].sort((a, b) => a.week - b.week);
  idx.weeks = weeks
    .filter((w) => w.points.length)
    .map((w) => ({ week: w.week, from: w.points[0][0], to: w.points[w.points.length - 1][0], points: w.points.length }));
  idx.points = thinSeason(weeks.flatMap((w) => w.points));
  writeJson(join(out, st.slug, String(idx.season), "index.json"), idx);
  const leaguePath = join(out, st.slug, "index.json");
  const league = readJson<OddsLeagueIndex>(leaguePath) ?? { seasons: [] };
  if (!league.seasons.includes(idx.season)) {
    league.seasons = [...league.seasons, idx.season].sort((a, b) => a - b);
    writeJson(leaguePath, league);
  }
}

/** Open or extend the league's live window; called each tick its starters are on the field. */
function extendWindow(out: string, st: LeagueState, kickoff: number, t: number) {
  if (!st.index) return;
  const windows = st.index.windows;
  const last: LiveWindow | undefined = windows[windows.length - 1];
  if (last && kickoff - last[1] <= WINDOW_JOIN_SECONDS) last[1] = Math.max(last[1], t);
  else windows.push([Math.min(kickoff, t), t]);
  writeJson(join(out, st.slug, String(st.index.season), "index.json"), st.index);
}

function runSample(slug: string): Promise<SampleResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-warnings", SCRIPT, "sample"], {
      cwd: ROOT,
      env: { ...process.env, LEAGUE: slug },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(stdout.trim().split("\n").pop() ?? "") as SampleResult);
      } catch {
        resolve({ status: "idle", reason: `sample exited ${code}` });
      }
    });
  });
}

const git = (out: string, ...args: string[]): string =>
  execFileSync("git", ["-C", out, ...args], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).trim();

/**
 * Commit and push the branch. ONE COMMIT PER DAY: a run on the same UTC day as
 * the branch's last commit amends it and force-pushes. A commit per sample
 * would store a fresh copy of the week's file every minute of a Sunday; one a
 * day keeps a recoverable history at a few hundred commits a season.
 * The force is safe because the workflow's concurrency group means this is the
 * only writer.
 */
function push(out: string, enabled: boolean) {
  if (!enabled) return;
  // Vercel builds a preview for every branch push, and this branch holds only
  // JSON, so each push mailed a failed deployment. Vercel reads vercel.json from
  // the commit it is deploying, never from main, so the opt-out has to live on
  // this branch. Harmless to the browser, which reads files by path.
  const vercel = join(out, "vercel.json");
  const optOut = `${JSON.stringify({ git: { deploymentEnabled: false } }, null, 2)}\n`;
  if (!existsSync(vercel) || readFileSync(vercel, "utf8") !== optOut) writeFileSync(vercel, optOut);
  git(out, "add", "-A");
  try {
    git(out, "diff", "--cached", "--quiet");
    return; // Nothing staged.
  } catch {
    // Something staged.
  }
  const today = new Date().toISOString().slice(0, 10);
  let amend = false;
  try {
    const [email, day] = git(out, "log", "-1", "--format=%ae %cd", "--date=format:%Y-%m-%d").split(" ");
    amend = email.includes("github-actions[bot]") && day === today;
  } catch {
    // No commits yet.
  }
  const msg = `Record season odds through ${new Date().toISOString().slice(0, 16)}Z`;
  git(out, "commit", "-q", ...(amend ? ["--amend"] : []), "-m", msg);
  git(out, "push", "-q", ...(amend ? ["--force"] : []), "origin", "HEAD:refs/heads/odds-history");
  log(`pushed${amend ? " (amended)" : ""}`);
}

function leagues(): string[] {
  const only = arg("league");
  const dir = join(ROOT, "config", "leagues");
  return readdirSync(dir)
    .filter((s) => existsSync(join(dir, s, "league.json")))
    .filter((s) => !only || s === only)
    .sort();
}

async function record() {
  const out = arg("out") ?? ".odds-history";
  const pushing = flag("push");
  const once = flag("once");
  const hold = flag("hold");
  const deadline = now() + Number(arg("max-minutes") ?? 340) * 60;
  const states = leagues().map(
    (slug): LeagueState => ({
      slug,
      season: null,
      index: null,
      weeks: new Map(),
      starterTeams: null,
      lastSampleAt: 0,
      wasActive: false,
      live: false,
    }),
  );
  // Seed each league from its newest recorded season, so the hourly quiet
  // cadence survives across runs.
  for (const st of states) {
    const seasons = readJson<OddsLeagueIndex>(join(out, st.slug, "index.json"))?.seasons ?? [];
    if (seasons.length) loadSeason(out, st, seasons[seasons.length - 1]);
    // A recorded season is reason enough to hold until the first sample says otherwise.
    st.live = st.season != null;
  }
  let lastPush = now();
  let dirty = false;

  for (;;) {
    const t = now();
    const games = (await nflGames()) ?? [];
    const onField = games.filter((g) => g.inProgress);

    for (const st of states) {
      // How many of this league's starters are playing right now.
      const playing = onField.filter((g) => g.teams.some((tm) => st.starterTeams?.[tm]));
      const activity = playing.reduce(
        (n, g) => n + g.teams.reduce((m, tm) => m + (st.starterTeams?.[tm] ?? 0), 0),
        0,
      );
      // Unknown starters with football on: sample to find out who they are.
      const unknown = st.starterTeams == null && onField.length > 0;
      const interval = sampleIntervalMinutes(activity);
      const due = unknown || t - st.lastSampleAt >= interval * 60 - 5;
      // A window just closed: take the settled state now, not in an hour.
      const closing = st.wasActive && activity === 0;
      if (due || closing) {
        const s = await runSample(st.slug);
        if (s.status === "ok") {
          st.live = true;
          const stored = apply(out, st, s, activity > 0, closing);
          dirty = true;
          log(`${st.slug} w${s.week} activity=${activity} every ${interval}m ${stored ? "STORED" : "unchanged"}`);
        } else {
          log(`${st.slug} idle: ${s.reason}`);
          st.lastSampleAt = t;
          if (s.reason === "no live season" || s.reason === "nothing left to play") st.live = false;
        }
      }
      // Recomputed after the sample, which may have just learned the starters.
      const nowPlaying = onField.filter((g) => g.teams.some((tm) => st.starterTeams?.[tm]));
      if (nowPlaying.length) {
        extendWindow(out, st, Math.min(...nowPlaying.map((g) => g.start)), t);
        dirty = true;
      }
      st.wasActive = nowPlaying.length > 0;
    }

    const nextKickoff = Math.min(...games.filter((g) => !g.done && !g.inProgress && g.start > t).map((g) => g.start));
    const football = onField.length > 0 || nextKickoff - t <= STAY_FOR_KICKOFF_SECONDS;
    const stay = !once && now() < deadline && (football || (hold && states.some((st) => st.live)));
    if (dirty && (!stay || now() - lastPush >= PUSH_EVERY_SECONDS)) {
      push(out, pushing);
      lastPush = now();
      dirty = false;
    }
    if (!stay) break;
    // Quiet under --hold: look again in five minutes, never past the deadline.
    const tick = football ? 60 : Math.min(QUIET_POLL_SECONDS, Math.max(0, deadline - now()));
    await new Promise((r) => setTimeout(r, Math.max(5, tick - (now() - t)) * 1000));
  }
  if (dirty) push(out, pushing);
}

// ===================================================================== main

const cmd = process.argv[2];
if (cmd === "sample") {
  sample()
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => {
      console.error(e);
      console.log(JSON.stringify({ status: "idle", reason: String(e?.message ?? e) }));
    });
} else if (cmd === "record") {
  record().catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  console.error("usage: node scripts/odds.ts record --out=<dir> [--push] | sample");
  process.exit(2);
}
