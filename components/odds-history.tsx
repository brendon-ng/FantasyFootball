"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Segmented } from "@/components/form";
import { useIdentity } from "@/components/identity";
import { EmptyState, Panel, PanelHeader, Skeleton, fmt } from "@/components/ui";
import {
  QUIET_RATE,
  gameTimeAxis,
  oddsBaseUrl,
  titleIfIn,
  valueAt,
  weekFile,
  type OddsLeagueIndex,
  type OddsPoint,
  type OddsSeasonIndex,
  type OddsTeam,
  type OddsWeekFile,
  type TimeAxis,
} from "@/lib/odds-history";
import { useUrlState } from "@/lib/url-state";

/**
 * How the season odds moved, one small chart per figure on a shared time axis.
 *
 * SMALL MULTIPLES, NOT ONE CHART WITH A METRIC SWITCH. "Did my title odds fall
 * when my playoff odds did?" is a question across figures, and a switch hides
 * the answer behind a tap. Stacked on one axis, a Sunday reads straight down.
 *
 * FOCUS + CONTEXT. Ten or twelve coloured lines on one chart are spaghetti, so
 * every team is drawn as a faint line and only PINNED teams get colour — your
 * own in identity violet, others from the dataviz palette in pin order. Tap a
 * name or a line to pin it. The faint field is still worth drawing: it is where
 * a pinned line sits in the race.
 *
 * LINKED. One crosshair runs through every chart, and hovering a line
 * highlights that team in all of them, so the figures for one moment and one
 * team can be read together.
 *
 * STEP LINES, BECAUSE THAT IS WHAT WAS RECORDED. The recorder keeps a point
 * only when a figure moves past the deadband (`lib/odds-history.ts`), so the
 * truth between two points is "unchanged, give or take half a point" — a
 * sloped line would invent a gradual change that never happened, and a trade
 * would appear to leak in over a day and a half.
 *
 * GAME TIME. Quiet days are compressed, the way a stock chart skips nights, so
 * a Sunday gets the width it deserves and a Tuesday gets a sliver. The shaded
 * bands are when the league's starters were on the field.
 *
 * Fetched in the browser from the `odds-history` branch — nothing here is
 * baked, so it is as fresh as the recorder (minutes) plus GitHub's five-minute
 * raw cache, not the deploy.
 */

/** Team -> display label: full name alone, first names for a shared team. */
export interface OddsOwner {
  name: string;
  firstName: string;
}

/** The validated dark palette (see components/finish-timeline.tsx), minus the slot nearest identity violet. */
const PIN_HUES = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#e66767"];
/** Identity violet — a literal for the same reason identity.tsx uses one. */
const ME = "#a78bfa";
const MUTED = "#55555f";
/**
 * Past the palette, hues repeat on a DASHED line rather than new hues being
 * invented — the same composite encoding as the finish timeline. There is no
 * cap on pins: pinning is also how a reader chooses what "Fit pinned" fits.
 */
const DASH = "5 3";

type ChartKey = "playoffs" | "bye" | "champion" | "titleIfIn" | "lastPlace";
const CHARTS: Array<{ key: ChartKey; title: string; hint: string }> = [
  { key: "playoffs", title: "Make the playoffs", hint: "Chance of a playoff spot" },
  { key: "bye", title: "First-round bye", hint: "Chance of a top seed that skips round one" },
  { key: "champion", title: "Win the title", hint: "Chance of winning the championship" },
  {
    key: "titleIfIn",
    title: "Title if in",
    hint: "Title odds given a playoff spot — left blank below a 2% playoff chance, where it is noise",
  },
  { key: "lastPlace", title: "Finish last", hint: "Chance of finishing last" },
];

const read = (key: ChartKey, p: OddsPoint, team: number, T: number): number | null =>
  key === "titleIfIn" ? titleIfIn(p, team, T) : valueAt(p, key, team, T);

// --------------------------------------------------------------------- data

type Load<T> = { status: "loading" } | { status: "missing" } | { status: "ok"; data: T };

function useJson<T>(url: string | null): Load<T> {
  const [state, setState] = useState<{ url: string; load: Load<T> } | null>(null);
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    fetch(url, { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled) setState({ url, load: data ? { status: "ok", data: data as T } : { status: "missing" } });
      })
      .catch(() => {
        if (!cancelled) setState({ url, load: { status: "missing" } });
      });
    return () => {
      cancelled = true;
    };
  }, [url]);
  return state?.url === url ? state.load : { status: "loading" };
}

/** The last point at or before `t` — a step series' value at that moment. */
function pointAt(points: readonly OddsPoint[], t: number): OddsPoint | null {
  let lo = 0;
  let hi = points.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 ? points[found] : null;
}

const niceMax = (v: number): number => [0.1, 0.25, 0.5, 1].find((m) => v <= m + 1e-9) ?? 1;

/** A chart's vertical range, as probabilities: `[bottom, top]`. */
type YRange = readonly [number, number];

/**
 * How a chart picks its scale. `all` is zero to a round ceiling over every
 * team; `pinned` fits the pinned teams alone, so a race at the top is not
 * flattened by the teams at the bottom.
 */
type ScaleMode = "all" | "pinned";

/**
 * The narrowest a fitted range may be. The recorder's deadband is half a point,
 * so anything tighter is a few steps of noise blown up to fill the chart.
 */
const MIN_SPAN = 0.05;
const STEPS = [0.01, 0.02, 0.025, 0.05, 0.1, 0.2, 0.25, 0.5];

/**
 * A readable range around `lo..hi`: padded a little so a line does not ride
 * the edge, kept inside 0..100%, and snapped to a step that leaves a round
 * midpoint for the middle gridline.
 */
function fitRange(lo: number, hi: number): YRange {
  if (hi - lo < MIN_SPAN) {
    const mid = (lo + hi) / 2;
    lo = mid - MIN_SPAN / 2;
    hi = mid + MIN_SPAN / 2;
  }
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  if (lo < 0) [lo, hi] = [0, hi - lo];
  if (hi > 1) [lo, hi] = [lo - (hi - 1), 1];
  lo = Math.max(0, lo);
  const step = STEPS.find((s) => s * 4 >= hi - lo) ?? 1;
  lo = Math.max(0, Math.floor(lo / step + 1e-9) * step);
  hi = Math.min(1, Math.ceil(hi / step - 1e-9) * step);
  // An even number of steps, so the middle gridline lands on one.
  if (Math.round((hi - lo) / step) % 2) {
    if (hi + step <= 1 + 1e-9) hi += step;
    else lo = Math.max(0, lo - step);
  }
  return [lo, hi];
}

/** A gridline label: whole where it is whole, to the tenth where it is not. */
const tick = (v: number): string => `${+(v * 100).toFixed(1)}%`;

/**
 * Through `fmt.pct`, to the tenth — the precision the history is stored at and
 * the one the standings print, so a figure reads the same on both pages.
 */
const pct = (v: number | null): string => (v == null ? "—" : fmt.pct(v));

/**
 * A two-finger compare's change, in percentage POINTS, signed left to right in
 * time. One decimal, the precision the figures themselves print at; a change
 * too small to show at that precision reads 0.0 rather than a signed nothing.
 */
const deltaPts = (a: number | null, b: number | null): string => {
  if (a == null || b == null) return "—";
  const d = (b - a) * 100;
  if (Math.abs(d) < 0.05) return "0.0 pts";
  return `${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(1)} pts`;
};

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(el);
    setWidth(Math.floor(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function agoLabel(t: number): string {
  const mins = Math.max(0, Math.round((Date.now() / 1000 - t) / 60));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

const momentLabel = (t: number): string =>
  new Date(t * 1000).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const kickoffLabel = (t: number): string => {
  const d = new Date(t * 1000);
  const day = d.toLocaleDateString(undefined, { weekday: "short" });
  const h = d.getHours();
  return `${day} ${h % 12 || 12}${h < 12 ? "a" : "p"}`;
};


/** A range up to this many weeks loads every stored point; wider ranges use the thinned season series. */
const FULL_RES_WEEKS = 4;

/**
 * Every stored point of the given weeks, merged — null until ALL have loaded,
 * so the chart never draws one week at full resolution beside another at the
 * season's. Cached per file for the life of the page: a week file only grows
 * at its end, and a reader brushing back and forth should not refetch.
 */
function useWeekPoints(base: string, weeks: readonly number[]): OddsPoint[] | null {
  const [files, setFiles] = useState<Record<string, OddsPoint[] | "missing">>({});
  const key = weeks.join(",");
  useEffect(() => {
    let cancelled = false;
    for (const w of weeks) {
      const url = `${base}/${weekFile(w)}`;
      if (files[url]) continue;
      fetch(url, { cache: "no-cache" })
        .then((r) => (r.ok ? (r.json() as Promise<OddsWeekFile>) : null))
        .then((f) => {
          if (!cancelled) setFiles((prev) => ({ ...prev, [url]: f?.points ?? "missing" }));
        })
        .catch(() => {
          if (!cancelled) setFiles((prev) => ({ ...prev, [url]: "missing" }));
        });
    }
    return () => {
      cancelled = true;
    };
    // `key` stands in for `weeks`; `files` is read only to skip what is cached.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, key]);
  return useMemo(() => {
    if (!weeks.length) return null;
    const loaded = weeks.map((w) => files[`${base}/${weekFile(w)}`]);
    if (loaded.some((f) => f == null || f === "missing")) return null;
    return (loaded as OddsPoint[][]).flat().sort((a, b) => a[0] - b[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, base, key]);
}

function rangeLabel(span: { a: number; b: number } | null, custom: { from: number; to: number } | null, all: boolean): string {
  if (custom) {
    const d = (t: number) => new Date(t * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric" });
    return `${d(custom.from)} – ${d(custom.to)}`;
  }
  if (span) return span.a === span.b ? `Week ${span.a}` : `Weeks ${span.a}–${span.b}`;
  return all ? "Whole season" : "";
}

// ------------------------------------------------------------------ the page

export function OddsHistory({
  owners,
  seasons: knownSeasons,
}: {
  owners: Record<string, OddsOwner>;
  /** Every season the league has a provider id for, newest last — the URL allow-list. */
  seasons: number[];
}) {
  const league = process.env.NEXT_PUBLIC_LEAGUE ?? "den-ops";
  const base = oddsBaseUrl();
  const leagueIndex = useJson<OddsLeagueIndex>(`${base}/${league}/index.json`);
  const recorded = leagueIndex.status === "ok" ? leagueIndex.data.seasons : [];
  const newest = recorded[recorded.length - 1];

  const [seasonParam, setSeason] = useUrlState(
    "season",
    knownSeasons.map(String),
    String(newest ?? knownSeasons[knownSeasons.length - 1] ?? ""),
  );
  const season = Number(seasonParam);
  const index = useJson<OddsSeasonIndex>(
    leagueIndex.status === "ok" && recorded.includes(season) ? `${base}/${league}/${season}/index.json` : null,
  );

  if (leagueIndex.status === "loading" || (leagueIndex.status === "ok" && recorded.includes(season) && index.status === "loading")) {
    return (
      <Panel>
        <PanelHeader title="Odds over time" />
        <div className="space-y-4 p-4 sm:p-5">
          <Skeleton className="h-8 w-full" />
          {CHARTS.map((c) => (
            <Skeleton key={c.key} className="h-28 w-full" />
          ))}
        </div>
      </Panel>
    );
  }
  if (index.status !== "ok") {
    return (
      <Panel>
        <PanelHeader title="Odds over time" />
        <EmptyState>
          {recorded.length
            ? `No odds were recorded for ${season}.`
            : "No odds have been recorded yet. The recorder starts with the next game window and fills in from there."}
        </EmptyState>
      </Panel>
    );
  }
  return (
    <SeasonOdds
      key={season}
      index={index.data}
      owners={owners}
      base={`${base}/${league}/${season}`}
      seasons={recorded}
      onSeason={(s) => setSeason(String(s))}
    />
  );
}

function SeasonOdds({
  index,
  owners,
  base,
  seasons,
  onSeason,
}: {
  index: OddsSeasonIndex;
  owners: Record<string, OddsOwner>;
  base: string;
  seasons: number[];
  onSeason: (s: number) => void;
}) {
  const T = index.teams.length;
  const weeks = index.weeks;
  const [cursor, setCursor] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  /**
   * The two-finger compare: the two moments being held, ordered in time, or
   * null. Shared by every chart like the crosshair, so a Sunday reads straight
   * down the stack; each chart's caption carries its own figures' change.
   */
  const [compare, setCompare] = useState<{ a: number; b: number } | null>(null);
  const end = Math.max(index.checkedAt, index.points[index.points.length - 1]?.[0] ?? 0);
  const seasonFrom = Math.min(index.points[0]?.[0] ?? end - 1, weeks[0]?.from ?? Infinity);
  /** Where each week starts, then the end — `bounds[i]..bounds[i+1]` is week i. */
  const bounds = useMemo(() => [...weeks.map((w) => w.from), end], [weeks, end]);

  // ---- the range: the season, a run of weeks (in the URL), or a brushed span
  //
  // `?week=12` and `?week=10-12`. A brushed span that is not whole weeks lives
  // in state only — it is a moment of exploring, not something to share — and
  // a brushed span that IS whole weeks becomes the URL form, which is what the
  // brush's snapping is for.
  const allowed = useMemo(() => {
    const out = ["season"];
    for (const a of weeks) for (const b of weeks) if (b.week >= a.week) out.push(a.week === b.week ? `${a.week}` : `${a.week}-${b.week}`);
    return out;
  }, [weeks]);
  const [range, setRange] = useUrlState("week", allowed, "season");
  const [custom, setCustom] = useState<{ from: number; to: number } | null>(null);
  const span = useMemo(() => {
    if (custom || range === "season") return null;
    const [a, b = a] = range.split("-").map(Number);
    return { a, b };
  }, [custom, range]);

  const domain = useMemo((): { from: number; to: number } => {
    if (custom) return custom;
    if (!span) return { from: seasonFrom, to: end };
    const ia = weeks.findIndex((w) => w.week === span.a);
    const ib = weeks.findIndex((w) => w.week === span.b);
    return { from: bounds[ia] ?? seasonFrom, to: bounds[ib + 1] ?? end };
  }, [custom, span, weeks, bounds, seasonFrom, end]);

  const selectSeason = useCallback(() => {
    setCustom(null);
    setRange("season");
    setCursor(null);
    setCompare(null);
  }, [setRange]);
  const selectWeeks = useCallback(
    (a: number, b: number) => {
      setCustom(null);
      setRange(a === b ? `${a}` : `${Math.min(a, b)}-${Math.max(a, b)}`);
      setCursor(null);
      setCompare(null);
    },
    [setRange],
  );
  /** From the brush. Whole weeks become the URL form; anything else stays a custom span. */
  const selectSpan = useCallback(
    (from: number, to: number) => {
      const ia = bounds.indexOf(from);
      const ib = bounds.indexOf(to);
      if (from <= seasonFrom && to >= end) selectSeason();
      else if (ia >= 0 && ib > ia) selectWeeks(weeks[ia].week, weeks[ib - 1].week);
      else {
        setRange("season");
        setCustom({ from, to });
        setCursor(null);
        setCompare(null);
      }
    },
    [bounds, seasonFrom, end, weeks, selectSeason, selectWeeks, setRange],
  );

  // The weeks the range touches. Up to four load at FULL resolution; past
  // that the thinned season series is already finer than the pixels.
  const covered = useMemo(
    () => weeks.filter((w, i) => w.from < domain.to && bounds[i + 1] > domain.from).map((w) => w.week),
    [weeks, bounds, domain],
  );
  const fullRes = useWeekPoints(base, covered.length <= FULL_RES_WEEKS ? covered : []);
  const points = fullRes ?? index.points;
  const axis = useMemo(
    () => gameTimeAxis(index.windows, domain.from, domain.to, QUIET_RATE),
    [index.windows, domain],
  );
  const seasonAxis = useMemo(
    () => gameTimeAxis(index.windows, seasonFrom, end, QUIET_RATE),
    [index.windows, seasonFrom, end],
  );

  // ---- teams, pins and colours
  const label = useCallback(
    (team: OddsTeam): string =>
      team.owners.length > 1
        ? team.owners.map((s) => owners[s]?.firstName ?? s).join(" & ")
        : (owners[team.owner]?.name ?? team.owner),
    [owners],
  );
  const shortLabel = useCallback(
    (team: OddsTeam): string => team.owners.map((s) => owners[s]?.firstName ?? s).join(" & "),
    [owners],
  );
  const { identity } = useIdentity();
  const mine = identity.kind === "owner" ? index.teams.findIndex((t) => t.owners.includes(identity.slug)) : -1;
  const latest = index.points[index.points.length - 1];
  const [pinState, setPins] = useState<number[] | null>(null);
  // Until somebody chooses: your own team, else the title favourite.
  const pins = useMemo(() => {
    if (pinState) return pinState;
    if (mine >= 0) return [mine];
    if (!latest) return [];
    let best = 0;
    for (let i = 1; i < T; i++) if ((valueAt(latest, "champion", i, T) ?? 0) > (valueAt(latest, "champion", best, T) ?? 0)) best = i;
    return [best];
  }, [pinState, mine, latest, T]);
  const { colorOf, dashed } = useMemo(() => {
    const colorOf = new Map<number, string>();
    const dashed = new Set<number>();
    let n = 0;
    for (const p of pins) {
      if (p === mine) {
        colorOf.set(p, ME);
        continue;
      }
      if (n >= PIN_HUES.length) dashed.add(p);
      colorOf.set(p, PIN_HUES[n++ % PIN_HUES.length]);
    }
    return { colorOf, dashed };
  }, [pins, mine]);
  const togglePin = useCallback(
    (team: number) => setPins(pins.includes(team) ? pins.filter((p) => p !== team) : [...pins, team]),
    [pins],
  );

  // ---- the vertical scale
  //
  // TWO WAYS, one for each thing people want. The SCALE toggle sets every
  // chart at once: all teams (zero to a round ceiling, the honest overview) or
  // fitted to the pinned teams, which is how a race at the top gets room — the
  // also-rans are clipped off the bottom instead of squashing it. DRAGGING THE
  // AXIS of one chart zooms that chart to the band dragged, for the case the
  // toggle cannot guess; double-click or "Reset zoom" undoes it. Choosing a
  // scale clears every drag, so the toggle always means what it says.
  const [scale, setScaleState] = useState<ScaleMode>("all");
  const [zoom, setZoom] = useState<Partial<Record<ChartKey, YRange>>>({});
  const setScale = useCallback((m: ScaleMode) => {
    setScaleState(m);
    setZoom({});
  }, []);
  const zoomChart = useCallback(
    (key: ChartKey, r: YRange | null) =>
      setZoom((z) => {
        const next = { ...z };
        if (r) next[key] = r;
        else delete next[key];
        return next;
      }),
    [],
  );

  // ---- the linked crosshair and hover
  const at = pointAt(points, cursor ?? domain.to);

  // A bye chart only where the format has byes at all.
  const charts = useMemo(
    () =>
      CHARTS.filter(
        (c) => c.key !== "bye" || index.points.some((p) => index.teams.some((_, i) => (valueAt(p, "bye", i, T) ?? 0) > 0)),
      ),
    [index, T],
  );

  const [wrapRef, width] = useWidth<HTMLDivElement>();
  const orderedTeams = useMemo(
    () =>
      index.teams
        .map((team, i) => ({ team, i }))
        .sort((a, b) => (latest ? (valueAt(latest, "playoffs", b.i, T) ?? 0) - (valueAt(latest, "playoffs", a.i, T) ?? 0) : 0)),
    [index.teams, latest, T],
  );

  return (
    <Panel>
      <PanelHeader
        title="Odds over time"
        meta={`checked ${agoLabel(index.checkedAt)}`}
        legend="Shaded bands are when the league's starters were on the field; quiet days are compressed. Tap a name or a line to pin it. Hold with two fingers to compare two moments. Drag up or down a chart's scale to zoom it."
      />
      <div className="space-y-3 border-b border-ink-600 px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-2">
          {seasons.length > 1 ? (
            <Segmented
              label="Season"
              value={String(index.season)}
              options={seasons.map((s) => ({ value: String(s), label: String(s) }))}
              onChange={(v) => onSeason(Number(v))}
            />
          ) : null}
          <WeekStrip
            weeks={weeks.map((w) => w.week)}
            span={span}
            custom={custom != null}
            onSeason={selectSeason}
            onWeeks={selectWeeks}
          />
          <div className="ml-auto">
            <Segmented
              label="Vertical scale"
              value={scale}
              options={[
                { value: "all", label: "All teams", hint: "Every chart from 0%, scaled to fit every team" },
                { value: "pinned", label: "Fit pinned", hint: "Every chart fitted to the pinned teams alone" },
              ]}
              onChange={setScale}
            />
          </div>
        </div>
        <Brush
          axis={seasonAxis}
          bounds={bounds}
          weeks={weeks.map((w) => w.week)}
          windows={index.windows}
          points={index.points}
          teams={T}
          pins={pins}
          colorOf={colorOf}
          dashed={dashed}
          domain={domain}
          onSpan={selectSpan}
          onWeek={(w) => selectWeeks(w, w)}
        />
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Teams to compare">
          {orderedTeams.map(({ team, i }) => {
            const color = colorOf.get(i);
            return (
              <button
                key={team.rosterId}
                type="button"
                data-me-exempt
                aria-pressed={!!color}
                onClick={() => togglePin(i)}
                onPointerEnter={() => setHover(i)}
                onPointerLeave={() => setHover(null)}
                className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  color ? "border-transparent bg-ink-600 text-chalk-100" : "border-ink-500 text-chalk-500 hover:text-chalk-200"
                }`}
              >
                <span
                  aria-hidden
                  className="h-2 w-2 rounded-full"
                  style={{
                    // A dashed line's chip is a ring: same hue, different mark.
                    background: color && !dashed.has(i) ? color : "transparent",
                    boxShadow: color ? (dashed.has(i) ? `inset 0 0 0 2px ${color}` : undefined) : `inset 0 0 0 1px ${MUTED}`,
                  }}
                />
                {shortLabel(team)}
              </button>
            );
          })}
          {/* Every team, then tap off the ones that should not shape the scale. */}
          <button
            type="button"
            onClick={() => setPins(orderedTeams.map(({ i }) => i))}
            className="px-1.5 py-1 text-xs text-chalk-500 hover:text-chalk-200"
          >
            All
          </button>
          {pins.length ? (
            <button
              type="button"
              onClick={() => setPins([])}
              className="px-1.5 py-1 text-xs text-chalk-500 hover:text-chalk-200"
            >
              Clear
            </button>
          ) : null}
        </div>
      </div>

      <div className="px-4 pb-3 pt-2 sm:px-5">
        <div className="flex min-h-5 flex-wrap items-center text-[11px] tabular text-chalk-500">
          {compare ? (
            <>
              {/* Both ends of the two-finger compare, in time order. The
                  figures themselves are per chart, in each caption. */}
              <span className="text-chalk-200">{momentLabel(compare.a)}</span>
              {weeks.length ? (
                <span className="ml-1.5 text-chalk-600">
                  W{weeks.filter((w) => w.from <= compare.a).pop()?.week ?? weeks[0].week}
                </span>
              ) : null}
              <span className="mx-1.5 text-chalk-600">→</span>
              <span className="text-chalk-200">{momentLabel(compare.b)}</span>
              {weeks.length ? (
                <span className="ml-1.5 text-chalk-600">
                  W{weeks.filter((w) => w.from <= compare.b).pop()?.week ?? weeks[0].week}
                </span>
              ) : null}
            </>
          ) : (
            <>
              {cursor != null
                ? momentLabel(cursor)
                : domain.to >= end
                  ? `Now · ${momentLabel(index.checkedAt)}`
                  : momentLabel(domain.to)}
              {weeks.length ? (
                <span className="ml-2 text-chalk-600">
                  · Week {weeks.filter((w) => w.from <= (cursor ?? domain.to)).pop()?.week ?? weeks[0].week}
                </span>
              ) : null}
            </>
          )}
          <span className="ml-auto text-chalk-600">{rangeLabel(span, custom, covered.length === weeks.length)}</span>
        </div>
        <div ref={wrapRef} className="space-y-1">
          {width > 0
            ? charts.map((c) => (
                <div key={c.key}>
                  <OddsChart
                    chart={c}
                    width={width}
                    points={points}
                    teams={index.teams}
                    axis={axis}
                    domain={domain}
                    windows={index.windows}
                    weeks={weeks}
                    pins={pins}
                    colorOf={colorOf}
                    dashed={dashed}
                    hover={hover}
                    scale={scale}
                    zoom={zoom[c.key] ?? null}
                    onZoom={(r) => zoomChart(c.key, r)}
                    cursor={cursor}
                    at={at}
                    compare={compare}
                    onCompare={setCompare}
                    label={shortLabel}
                    fullLabel={label}
                    onCursor={setCursor}
                    onHover={setHover}
                    onPick={togglePin}
                  />
                  {/* Every chart carries its own time axis, so none has to be
                      read against the one at the bottom of the stack. */}
                  <XAxis width={width} axis={axis} domain={domain} weeks={weeks} windows={index.windows} season={covered.length > 2} />
                </div>
              ))
            : null}
        </div>
      </div>
      <p className="border-t border-ink-700 px-4 py-2.5 text-[11px] text-chalk-600 sm:px-5">
        Recorded as often as every minute while the league&apos;s starters are playing and hourly otherwise; a point is
        kept whenever any team&apos;s figure moves half a point. Same simulation as the standings.
      </p>
    </Panel>
  );
}


// ------------------------------------------------------------- range pickers

/**
 * Season, one week, or a run of weeks. TAP A WEEK, THEN ANOTHER, and the range
 * between them is selected — the pattern of a date-range picker, because a
 * second control for "to" doubles the chrome for something people do with two
 * taps. Tapping a lone selected week again goes back to the season; from a
 * range, a tap starts over. Shift-click extends from the last week tapped.
 */
function WeekStrip({
  weeks,
  span,
  custom,
  onSeason,
  onWeeks,
}: {
  weeks: number[];
  span: { a: number; b: number } | null;
  custom: boolean;
  onSeason: () => void;
  onWeeks: (a: number, b: number) => void;
}) {
  const [anchor, setAnchor] = useState<number | null>(null);
  const click = (w: number, shift: boolean) => {
    if (shift && (anchor ?? span?.a) != null) return onWeeks(anchor ?? span!.a, w);
    if (span && span.a === span.b) {
      if (span.a === w) return onSeason();
      return onWeeks(span.a, w);
    }
    setAnchor(w);
    onWeeks(w, w);
  };
  const isSeason = !span && !custom;
  return (
    <div
      role="group"
      aria-label="Weeks to show — tap a week, then another for a range"
      className="inline-flex h-9 max-w-full items-stretch gap-0.5 overflow-x-auto rounded-lg border border-ink-500 bg-ink-850 p-0.5"
    >
      <button
        type="button"
        aria-pressed={isSeason}
        onClick={onSeason}
        className={`shrink-0 rounded-md px-3 text-[13px] transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-dim ${
          isSeason ? "bg-ink-600 text-chalk-100" : "text-chalk-500 hover:text-chalk-200"
        }`}
      >
        Season
      </button>
      {weeks.map((w) => {
        const on = !!span && w >= span.a && w <= span.b;
        const edge = !!span && (w === span.a || w === span.b);
        return (
          <button
            key={w}
            type="button"
            aria-pressed={on}
            title={span && span.a === span.b && span.a !== w ? `Weeks ${Math.min(span.a, w)}–${Math.max(span.a, w)}` : `Week ${w}`}
            onClick={(e) => click(w, e.shiftKey)}
            className={`shrink-0 px-2 text-[13px] tabular transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-dim ${
              on
                ? `${edge ? "bg-ink-600 text-chalk-100" : "bg-ink-700 text-chalk-200"} ${w === span!.a ? "rounded-l-md" : ""} ${w === span!.b ? "rounded-r-md" : ""}`
                : "rounded-md text-chalk-500 hover:text-chalk-200"
            }`}
          >
            W{w}
          </button>
        );
      })}
    </div>
  );
}

const BRUSH_H = 40;
/** A brushed edge this close to a week boundary lands on it, which is what makes "brush three weeks" land on exactly three weeks. */
const SNAP_PX = 10;

/**
 * The whole season in miniature, with the shown range as a window over it.
 *
 * FOR ANY RANGE THE WEEK STRIP CANNOT SAY — a Sunday through the following
 * Thursday, the last hour of a Monday night. Drag across empty space to draw a
 * range, drag the window to move it, drag its edges to resize; a tap selects
 * that week. Edges SNAP to week boundaries, so a range that is whole weeks
 * becomes the shareable `?week=10-12` rather than an anonymous span.
 *
 * It draws the pinned teams' playoff odds, so the window can be put around a
 * swing without first finding it in the big charts.
 */
function Brush({
  axis,
  bounds,
  weeks,
  windows,
  points,
  teams,
  pins,
  colorOf,
  dashed,
  domain,
  onSpan,
  onWeek,
}: {
  axis: TimeAxis;
  bounds: number[];
  weeks: number[];
  windows: ReadonlyArray<[number, number]>;
  points: readonly OddsPoint[];
  teams: number;
  pins: number[];
  colorOf: Map<number, string>;
  /** Pinned teams drawn dashed, their hue being a repeat. */
  dashed: ReadonlySet<number>;
  domain: { from: number; to: number };
  onSpan: (from: number, to: number) => void;
  onWeek: (week: number) => void;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const W = Math.max(1, width);
  const px = useCallback((t: number) => axis.x(t) * W, [axis, W]);
  const [drag, setDrag] = useState<{ mode: "new" | "l" | "r" | "pan"; origin: number; start: number; x0: number; x1: number } | null>(null);

  const lines = useMemo(
    () =>
      pins.map((i) => {
        let d = "";
        for (const p of points) {
          const v = valueAt(p, "playoffs", i, teams);
          if (v == null) continue;
          const x = px(p[0]).toFixed(1);
          const y = (3 + (1 - v) * (BRUSH_H - 6)).toFixed(1);
          d += d ? `H${x}V${y}` : `M${x} ${y}`;
        }
        return d ? `${d}H${W}` : "";
      }),
    [pins, points, teams, px, W],
  );

  const sel = drag ? { x0: Math.min(drag.x0, drag.x1), x1: Math.max(drag.x0, drag.x1) } : { x0: px(domain.from), x1: px(domain.to) };
  const local = (e: React.PointerEvent) => Math.min(W, Math.max(0, e.clientX - e.currentTarget.getBoundingClientRect().left));
  const snap = (x: number) => {
    let best = x;
    let dist = SNAP_PX;
    for (const b of bounds) {
      const d = Math.abs(px(b) - x);
      if (d < dist) {
        dist = d;
        best = px(b);
      }
    }
    return best;
  };
  const toTime = (x: number) => {
    // An edge that snapped returns the boundary's EXACT time, so the parent
    // can recognise whole weeks by equality.
    const b = bounds.find((t) => Math.abs(px(t) - x) < 0.01);
    return b ?? Math.round(axis.t(x / W));
  };

  return (
    <div ref={ref} className="select-none">
      {width > 0 ? (
        <svg
          width={W}
          height={BRUSH_H}
          className="block cursor-crosshair rounded-md"
          style={{ touchAction: "none" }}
          role="slider"
          aria-label="Time range — drag to choose, drag the window to move it"
          aria-valuetext={`${momentLabel(domain.from)} to ${momentLabel(domain.to)}`}
          onPointerDown={(e) => {
            const x = local(e);
            e.currentTarget.setPointerCapture(e.pointerId);
            const mode = Math.abs(x - sel.x0) < 8 ? "l" : Math.abs(x - sel.x1) < 8 ? "r" : x > sel.x0 && x < sel.x1 ? "pan" : "new";
            setDrag({ mode, origin: x, start: x, x0: mode === "new" ? x : sel.x0, x1: mode === "new" ? x : sel.x1 });
          }}
          onPointerMove={(e) => {
            if (!drag) return;
            const x = local(e);
            if (drag.mode === "new") setDrag({ ...drag, x1: x });
            else if (drag.mode === "l") setDrag({ ...drag, x0: x });
            else if (drag.mode === "r") setDrag({ ...drag, x1: x });
            else {
              const width = drag.x1 - drag.x0;
              const shift = Math.min(W - drag.x1, Math.max(-drag.x0, x - drag.start));
              setDrag({ ...drag, start: x, x0: drag.x0 + shift, x1: drag.x0 + shift + width });
            }
          }}
          onPointerUp={(e) => {
            if (!drag) return;
            const x = local(e);
            setDrag(null);
            const lo = Math.min(drag.x0, drag.x1);
            const hi = Math.max(drag.x0, drag.x1);
            // A tap, not a drag: select the week under it.
            if (Math.abs(x - drag.origin) < 4 && (drag.mode === "new" || drag.mode === "pan")) {
              const t = axis.t(x / W);
              const i = bounds.findIndex((b, k) => t >= b && t < (bounds[k + 1] ?? Infinity));
              if (i >= 0 && i < weeks.length) onWeek(weeks[i]);
              return;
            }
            const a = snap(lo);
            const b = snap(hi);
            if (b - a < 4) return;
            onSpan(toTime(a), toTime(b));
          }}
          onPointerCancel={() => setDrag(null)}
        >
          <rect x={0} y={0} width={W} height={BRUSH_H} fill="#0b0b0e" />
          {windows.map(([a, b]) => (
            <rect key={a} x={px(a)} y={0} width={Math.max(1, px(b) - px(a))} height={BRUSH_H} fill="#16161b" />
          ))}
          {bounds.slice(1, -1).map((b) => (
            <line key={b} x1={px(b)} x2={px(b)} y1={0} y2={BRUSH_H} stroke="#2a2a33" />
          ))}
          {lines.map((d, k) => (d ? <path key={pins[k]} d={d} fill="none" stroke={colorOf.get(pins[k])} strokeDasharray={dashed.has(pins[k]) ? DASH : undefined} strokeWidth={1.25} strokeOpacity={0.9} /> : null))}
          {/* Everything outside the window is dimmed; the window itself is outlined with grab handles. */}
          <rect x={0} y={0} width={Math.max(0, sel.x0)} height={BRUSH_H} fill="#08080a" fillOpacity={0.6} pointerEvents="none" />
          <rect x={sel.x1} y={0} width={Math.max(0, W - sel.x1)} height={BRUSH_H} fill="#08080a" fillOpacity={0.6} pointerEvents="none" />
          <rect
            x={sel.x0 + 0.5}
            y={0.5}
            width={Math.max(1, sel.x1 - sel.x0 - 1)}
            height={BRUSH_H - 1}
            fill="none"
            stroke="#b8b8c4"
            strokeOpacity={0.7}
            rx={3}
            pointerEvents="none"
          />
          {[sel.x0, sel.x1].map((x, k) => (
            <rect key={k} x={x - 2} y={BRUSH_H / 2 - 8} width={4} height={16} rx={2} fill="#f4f4f6" pointerEvents="none" />
          ))}
        </svg>
      ) : (
        <div style={{ height: BRUSH_H }} />
      )}
    </div>
  );
}

// ----------------------------------------------------------------- one chart

const H = 112;
const GUTTER = 34;
const PAD_TOP = 6;
const PAD_BOTTOM = 4;

function OddsChart({
  chart,
  width,
  points,
  teams,
  axis,
  domain,
  windows,
  weeks,
  pins,
  colorOf,
  dashed,
  hover,
  scale,
  zoom,
  onZoom,
  cursor,
  at,
  compare,
  onCompare,
  label,
  fullLabel,
  onCursor,
  onHover,
  onPick,
}: {
  chart: (typeof CHARTS)[number];
  width: number;
  points: readonly OddsPoint[];
  teams: readonly OddsTeam[];
  axis: TimeAxis;
  domain: { from: number; to: number };
  windows: ReadonlyArray<[number, number]>;
  weeks: OddsSeasonIndex["weeks"];
  pins: number[];
  colorOf: Map<number, string>;
  /** Pinned teams drawn dashed, their hue being a repeat. */
  dashed: ReadonlySet<number>;
  hover: number | null;
  scale: ScaleMode;
  /** A range dragged on this chart's axis; wins over `scale` until reset. */
  zoom: YRange | null;
  onZoom: (r: YRange | null) => void;
  cursor: number | null;
  at: OddsPoint | null;
  /** The two moments being compared, ordered in time — see SeasonOdds. */
  compare: { a: number; b: number } | null;
  onCompare: (c: { a: number; b: number } | null) => void;
  label: (t: OddsTeam) => string;
  fullLabel: (t: OddsTeam) => string;
  onCursor: (t: number | null) => void;
  onHover: (team: number | null) => void;
  onPick: (team: number) => void;
}) {
  const T = teams.length;
  const plotW = Math.max(1, width - GUTTER);
  const px = useCallback((t: number) => GUTTER + axis.x(t) * plotW, [axis, plotW]);

  // Only the points that draw: the one in force at the start, everything inside.
  const visible = useMemo(() => {
    const first = pointAt(points, domain.from);
    const inside = points.filter((p) => p[0] > domain.from && p[0] <= domain.to);
    return first ? [first, ...inside] : inside;
  }, [points, domain]);

  // The scale. FITTED TO THE PINNED TEAMS ONLY, never the hovered one — a
  // range that moved under the pointer would make the line being read jump.
  // With nothing pinned, or every pinned value blank (title if in, below 2%),
  // it falls back to every team rather than inventing a range.
  const fitted = useMemo((): YRange => {
    const over = (who: readonly number[]) => {
      let lo = Infinity;
      let hi = -Infinity;
      for (const p of visible)
        for (const i of who) {
          const v = read(chart.key, p, i, T);
          if (v == null) continue;
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
      return hi >= lo ? ([lo, hi] as const) : null;
    };
    const pinned = scale === "pinned" ? over(pins) : null;
    if (pinned) return fitRange(pinned[0], pinned[1]);
    return [0, niceMax(over(teams.map((_, i) => i))?.[1] ?? 0)];
  }, [visible, chart.key, T, scale, pins, teams]);
  const [y0, y1] = zoom ?? fitted;
  const plotH = H - PAD_TOP - PAD_BOTTOM;
  const py = useCallback((v: number) => PAD_TOP + (1 - (v - y0) / (y1 - y0)) * plotH, [y0, y1, plotH]);
  /** Pixel -> value, the inverse of `py`, clamped to the chart. */
  const vy = (y: number) => y0 + (1 - Math.min(1, Math.max(0, (y - PAD_TOP) / plotH))) * (y1 - y0);
  const inRange = (v: number) => v >= y0 - 1e-9 && v <= y1 + 1e-9;
  const clipId = useId();

  // Dragging the axis: where it started and where it is, in pixels.
  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null);
  const gutterY = (e: React.PointerEvent<HTMLDivElement>) => e.clientY - e.currentTarget.getBoundingClientRect().top;

  // One step path per team, rebuilt only when the data or the size changes.
  const paths = useMemo(
    () =>
      teams.map((_, i) => {
        let d = "";
        let pen = false;
        for (const p of visible) {
          const v = read(chart.key, p, i, T);
          const x = px(Math.max(p[0], domain.from));
          if (v == null) {
            pen = false;
            continue;
          }
          const y = py(v);
          d += pen ? `H${x.toFixed(1)}V${y.toFixed(1)}` : `M${x.toFixed(1)} ${y.toFixed(1)}`;
          pen = true;
        }
        if (pen) d += `H${px(domain.to).toFixed(1)}`;
        return d;
      }),
    [teams, visible, chart.key, T, px, py, domain],
  );

  const svgRef = useRef<SVGSVGElement>(null);
  const locate = (e: { clientX: number; clientY: number }) => {
    const rect = svgRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < GUTTER) return null;
    const t = axis.t(Math.min(1, Math.max(0, (x - GUTTER) / plotW)));
    // The team whose line is nearest the pointer, within 10px.
    const p = pointAt(points, t);
    let nearest: number | null = null;
    let best = 10;
    if (p) {
      for (let i = 0; i < T; i++) {
        const v = read(chart.key, p, i, T);
        if (v == null || !inRange(v)) continue;
        const dist = Math.abs(py(v) - y);
        if (dist < best) {
          best = dist;
          nearest = i;
        }
      }
    }
    return { t, nearest };
  };

  const shown = [...pins, ...(hover != null && !pins.includes(hover) ? [hover] : [])];
  const bands = windows.filter(([a, b]) => b > domain.from && a < domain.to);

  // ---- the two-finger compare, the Stocks gesture
  //
  // HOLD WITH TWO FINGERS and each finger gets a marker snapped to the nearest
  // recorded point; the caption reads the pinned teams at both ends and the
  // change between them, the header above the stack reads the two times.
  // Releasing either finger dismisses it and the remaining finger is the
  // ordinary crosshair again. A mouse has no second finger, so Shift-drag is
  // the same gesture with the press as one end and the drag as the other.
  //
  // SCROLL AND PINCH ARE CLAIMED ONLY WHILE TWO FINGERS ARE DOWN. The chart
  // keeps `touch-pan-y`, so one finger still scrolls the page; a non-passive
  // touchmove listener (React's are passive at the root, so preventDefault
  // there is ignored) stops the browser taking the two-finger gesture over
  // as a scroll or a pinch-zoom, and Safari's gesturestart is refused while
  // comparing for the same reason.
  const pointers = useRef(new Map<number, { x: number; type: string }>());
  /** The Shift-drag's anchor time, while one is running. */
  const anchor = useRef<number | null>(null);
  /** A compare just ended: the click it would otherwise fire must not pin a team. */
  const suppressClick = useRef(0);

  /** The recorded moment nearest a pixel — nearest on the compressed axis, as the finger sees it. */
  const snapTime = useCallback(
    (x: number): number => {
      let best = domain.from;
      let bestDist = Math.abs(px(domain.from) - x);
      for (const t of [...visible.map((p) => p[0]), domain.to]) {
        if (t < domain.from || t > domain.to) continue;
        const dist = Math.abs(px(t) - x);
        if (dist < bestDist) {
          best = t;
          bestDist = dist;
        }
      }
      return best;
    },
    [domain, px, visible],
  );

  const localX = (e: { clientX: number }) =>
    Math.min(width, Math.max(GUTTER, e.clientX - svgRef.current!.getBoundingClientRect().left));

  /** Re-derive the compare from the fingers currently down, or dismiss it. */
  const syncCompare = useCallback(() => {
    const touches = [...pointers.current.values()].filter((p) => p.type === "touch");
    if (touches.length >= 2) {
      const [a, b] = touches
        .slice(0, 2)
        .map((p) => snapTime(p.x))
        .sort((m, n) => m - n);
      onCompare({ a, b });
      onCursor(null);
      onHover(null);
    } else if (anchor.current == null) {
      onCompare(null);
    }
  }, [snapTime, onCompare, onCursor, onHover]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const claim = (e: TouchEvent) => {
      if (e.touches.length >= 2) e.preventDefault();
    };
    const refuseGesture = (e: Event) => {
      if ([...pointers.current.values()].filter((p) => p.type === "touch").length >= 2) e.preventDefault();
    };
    svg.addEventListener("touchmove", claim, { passive: false });
    svg.addEventListener("gesturestart", refuseGesture);
    return () => {
      svg.removeEventListener("touchmove", claim);
      svg.removeEventListener("gesturestart", refuseGesture);
    };
  }, []);

  const pointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    pointers.current.set(e.pointerId, { x: localX(e), type: e.pointerType });
    if (e.pointerType === "touch") {
      if ([...pointers.current.values()].filter((p) => p.type === "touch").length >= 2) {
        suppressClick.current = Date.now();
        syncCompare();
      }
    } else if (e.shiftKey) {
      // The mouse's second finger: press anchors one end, drag moves the other.
      e.currentTarget.setPointerCapture(e.pointerId);
      anchor.current = snapTime(localX(e));
      suppressClick.current = Date.now();
      onCompare({ a: anchor.current, b: anchor.current });
      onCursor(null);
      onHover(null);
    }
  };

  const pointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const held = pointers.current.get(e.pointerId);
    if (held) held.x = localX(e);
    const touches = [...pointers.current.values()].filter((p) => p.type === "touch");
    if (touches.length >= 2) {
      syncCompare();
      return;
    }
    if (anchor.current != null && e.pointerType !== "touch") {
      const t = snapTime(localX(e));
      onCompare({ a: Math.min(anchor.current, t), b: Math.max(anchor.current, t) });
      return;
    }
    const hit = locate(e);
    onCursor(hit?.t ?? null);
    onHover(hit?.nearest ?? null);
  };

  const pointerEnd = (e: React.PointerEvent<SVGSVGElement>) => {
    pointers.current.delete(e.pointerId);
    if (anchor.current != null && e.pointerType !== "touch") {
      anchor.current = null;
      onCompare(null);
      return;
    }
    // One finger lifted: the compare is over, whatever is still down.
    if (e.pointerType === "touch") syncCompare();
  };

  const atA = compare ? pointAt(points, compare.a) : null;
  const atB = compare ? pointAt(points, compare.b) : null;

  return (
    <figure className="relative">
      <figcaption className="flex min-h-5 flex-wrap items-baseline gap-x-3 gap-y-0.5 pl-[34px]">
        <span className="eyebrow" title={chart.hint}>
          {chart.title}
        </span>
        {shown.map((i) => (
          <span
            key={i}
            data-me-exempt
            className="tabular text-[11px]"
            style={{ color: colorOf.get(i) ?? "#f4f4f6" }}
            title={fullLabel(teams[i])}
          >
            {label(teams[i])}{" "}
            {compare
              ? `${pct(atA ? read(chart.key, atA, i, T) : null)} → ${pct(atB ? read(chart.key, atB, i, T) : null)} (${deltaPts(
                  atA ? read(chart.key, atA, i, T) : null,
                  atB ? read(chart.key, atB, i, T) : null,
                )})`
              : at
                ? pct(read(chart.key, at, i, T))
                : "—"}
          </span>
        ))}
        {zoom ? (
          <button
            type="button"
            onClick={() => onZoom(null)}
            className="ml-auto text-[11px] text-chalk-500 hover:text-chalk-200"
            title="Back to the chosen scale"
          >
            Reset zoom
          </button>
        ) : null}
      </figcaption>
      <div className="relative">
        <svg
          ref={svgRef}
          width={width}
          height={H}
          role="img"
          aria-label={`${chart.title}, every team over time`}
          className="block touch-pan-y select-none"
          onPointerDown={pointerDown}
          onPointerMove={pointerMove}
          onPointerUp={pointerEnd}
          onPointerCancel={pointerEnd}
          onPointerLeave={() => {
            if (!pointers.current.size && anchor.current == null) {
              onCursor(null);
              onHover(null);
            }
          }}
          onClick={(e) => {
            if (Date.now() - suppressClick.current < 500) return;
            const hit = locate(e);
            if (hit?.nearest != null) onPick(hit.nearest);
          }}
        >
          {/* Live windows: when the league's starters were on the field. */}
          {bands.map(([a, b]) => (
            <rect
              key={a}
              x={px(Math.max(a, domain.from))}
              y={PAD_TOP}
              width={Math.max(1, px(Math.min(b, domain.to)) - px(Math.max(a, domain.from)))}
              height={H - PAD_TOP - PAD_BOTTOM}
              fill="#16161b"
            />
          ))}
          {/* Week boundaries, the same ticks the axis under the chart labels. */}
          {weeks
            .filter((w) => w.from > domain.from && w.from < domain.to)
            .map((w) => (
              <line
                key={`wk-${w.week}`}
                x1={px(w.from)}
                x2={px(w.from)}
                y1={PAD_TOP}
                y2={H}
                stroke="#3a3a46"
                strokeWidth={1}
              />
            ))}
          {/* Gridlines at the bottom, the middle and the top. */}
          {[y0, (y0 + y1) / 2, y1].map((v) => (
            <g key={v}>
              <line x1={GUTTER} x2={width} y1={py(v)} y2={py(v)} stroke="#1e1e25" strokeWidth={1} />
              <text x={GUTTER - 6} y={py(v) + 3.5} textAnchor="end" fontSize={10} fill="#55555f" className="tabular">
                {tick(v)}
              </text>
            </g>
          ))}
          <clipPath id={clipId}>
            <rect x={GUTTER} y={PAD_TOP - 2} width={plotW} height={plotH + 4} />
          </clipPath>
          {/* The field, faint — then the pinned and hovered teams on top. A team
              outside a zoomed range is clipped off the edge, not squeezed in. */}
          <g clipPath={`url(#${clipId})`}>
            {paths.map((d, i) =>
              shown.includes(i) ? null : (
                <path key={i} d={d} fill="none" stroke={MUTED} strokeOpacity={0.55} strokeWidth={1} />
              ),
            )}
            {shown.map((i) => (
              <path
                key={`on-${i}`}
                d={paths[i]}
                fill="none"
                stroke={colorOf.get(i) ?? "#f4f4f6"}
                strokeDasharray={dashed.has(i) ? DASH : undefined}
                strokeWidth={hover === i ? 2.5 : 1.75}
                strokeLinejoin="round"
              />
            ))}
          </g>
          {/* The band being dragged on the axis. */}
          {drag ? (
            <rect
              x={GUTTER}
              y={Math.min(drag.a, drag.b)}
              width={plotW}
              height={Math.abs(drag.b - drag.a)}
              fill="#a1a1aa"
              fillOpacity={0.08}
              stroke="#7a7a89"
              strokeDasharray="3 3"
              pointerEvents="none"
            />
          ) : null}
          {/* The compare: the span between the two held moments shaded, a
              marker at each end, and each shown team's dot on both. */}
          {compare ? (
            <g pointerEvents="none">
              <rect
                x={px(compare.a)}
                y={PAD_TOP}
                width={Math.max(0, px(compare.b) - px(compare.a))}
                height={H - PAD_TOP - PAD_BOTTOM}
                fill="#f4f4f6"
                fillOpacity={0.05}
              />
              {[compare.a, compare.b].map((t, k) => (
                <line
                  key={k}
                  x1={px(t)}
                  x2={px(t)}
                  y1={PAD_TOP}
                  y2={H - PAD_BOTTOM}
                  stroke="#f4f4f6"
                  strokeOpacity={0.85}
                  strokeWidth={1}
                />
              ))}
              {shown.map((i) =>
                [atA, atB].map((p, k) => {
                  const v = p ? read(chart.key, p, i, T) : null;
                  return v == null || !inRange(v) ? null : (
                    <circle
                      key={`${i}-${k}`}
                      cx={px(k === 0 ? compare.a : compare.b)}
                      cy={py(v)}
                      r={3}
                      fill={colorOf.get(i) ?? "#f4f4f6"}
                      stroke="#0b0b0e"
                      strokeWidth={1}
                    />
                  );
                }),
              )}
            </g>
          ) : cursor != null && at ? (
            <g pointerEvents="none">
              <line x1={px(cursor)} x2={px(cursor)} y1={PAD_TOP} y2={H - PAD_BOTTOM} stroke="#7a7a89" strokeWidth={1} />
              {shown.map((i) => {
                const v = read(chart.key, at, i, T);
                return v == null || !inRange(v) ? null : (
                  <circle key={i} cx={px(cursor)} cy={py(v)} r={3} fill={colorOf.get(i) ?? "#f4f4f6"} />
                );
              })}
            </g>
          ) : null}
        </svg>
        {/* The axis is a handle: drag up or down it to zoom to that band. Its
            own element so it can claim the touch (touch-action: none) while the
            rest of the chart still scrolls the page. */}
        <div
          aria-hidden
          title="Drag to zoom; double-click to reset"
          className="absolute left-0 top-0 cursor-ns-resize"
          style={{ width: GUTTER, height: H, touchAction: "none" }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            const y = gutterY(e);
            setDrag({ a: y, b: y });
          }}
          onPointerMove={(e) => {
            if (drag) setDrag({ ...drag, b: gutterY(e) });
          }}
          onPointerUp={() => {
            if (drag && Math.abs(drag.b - drag.a) >= 8) {
              // To the half point, the precision a deadbanded line can honestly show.
              const snap = (v: number) => Math.round(v * 200) / 200;
              const lo = snap(vy(Math.max(drag.a, drag.b)));
              const hi = snap(vy(Math.min(drag.a, drag.b)));
              if (hi - lo >= 0.005) onZoom([lo, hi]);
            }
            setDrag(null);
          }}
          onPointerCancel={() => setDrag(null)}
          onDoubleClick={() => onZoom(null)}
        />
      </div>
    </figure>
  );
}

// ------------------------------------------------------------------ the axis

function XAxis({
  width,
  axis,
  domain,
  weeks,
  windows,
  season,
}: {
  width: number;
  axis: TimeAxis;
  domain: { from: number; to: number };
  weeks: OddsSeasonIndex["weeks"];
  windows: ReadonlyArray<[number, number]>;
  season: boolean;
}) {
  const plotW = Math.max(1, width - GUTTER);
  const px = (t: number) => GUTTER + axis.x(t) * plotW;
  // Two rows, both read the same way: every label STARTS where the thing it
  // names starts. The top row names the game days (Thu, Sun, Mon — with the
  // kickoff hour once the range is a week or two), the bottom row the weeks,
  // each after a tall tick on the boundary the charts above also draw. A label
  // that would run off the right edge is pinned to it instead, which only
  // happens to the week or day just begun, so it still sits beside its tick.
  type Label = { tick: number; text: string };
  const thin = (raw: Label[], gap: number) => {
    const out: Label[] = [];
    let last: Label | null = null;
    for (const l of raw) {
      // Two windows in a row on one day (a Monday double-header) are one day
      // to a reader, so the second is never a label of its own.
      const repeat = last?.text === l.text;
      last = l;
      if (repeat) continue;
      if (!out.length || l.tick - out[out.length - 1].tick >= gap) out.push(l);
    }
    return out;
  };
  const days = thin(
    windows
      .filter(([a, b]) => b > domain.from && a < domain.to)
      .map(([a]) => ({
        tick: px(Math.max(a, domain.from)),
        text: season ? new Date(a * 1000).toLocaleDateString(undefined, { weekday: "short" }) : kickoffLabel(a),
      })),
    season ? 26 : 46,
  );
  const weekLabels = thin(
    weeks
      .map((w, i) => ({ w, from: w.from, to: weeks[i + 1]?.from ?? domain.to }))
      .filter(({ from, to }) => to > domain.from && from < domain.to)
      .map(({ w, from }) => ({ tick: px(Math.max(from, domain.from)), text: `W${w.week}` })),
    24,
  );
  // 7.5px a character is generous for 10px text; it only decides whether a
  // label is near the right edge, and the browser's metrics do the placing.
  const place = (l: Label) =>
    l.tick + 3 + l.text.length * 7.5 > width
      ? { x: width, anchor: "end" as const }
      : { x: l.tick + 3, anchor: "start" as const };
  const row = (labels: Label[], y: number, fill: string, tickTop: number, tickBottom: number) =>
    labels.map((l) => {
      const at = place(l);
      return (
        <g key={`${y}-${l.text}-${l.tick}`}>
          <line x1={l.tick} x2={l.tick} y1={tickTop} y2={tickBottom} stroke="#3a3a46" />
          <text x={at.x} y={y} fontSize={10} fill={fill} textAnchor={at.anchor} className="tabular">
            {l.text}
          </text>
        </g>
      );
    });
  return (
    <svg width={width} height={30} className="block" aria-hidden>
      {row(days, 11, "#55555f", 0, 3)}
      {row(weekLabels, 25, "#9a9aa8", 0, 27)}
    </svg>
  );
}
