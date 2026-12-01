"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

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
const MAX_PINS = 4;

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

/** Through `fmt.pctWhole`, like every percentage on the site — never a false lock. */
const pct = (v: number | null): string => (v == null ? "—" : fmt.pctWhole(v));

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
  const [range, setRange] = useUrlState(
    "week",
    ["season", ...weeks.map((w) => String(w.week))],
    "season",
  );
  const week = range === "season" ? null : Number(range);
  const weekLoad = useJson<OddsWeekFile>(week != null ? `${base}/${weekFile(week)}` : null);

  // ---- the domain: the whole season, or one week at full resolution
  const end = Math.max(index.checkedAt, index.points[index.points.length - 1]?.[0] ?? 0);
  const domain = useMemo((): { from: number; to: number } => {
    if (week == null) return { from: index.points[0]?.[0] ?? end - 1, to: end };
    const i = weeks.findIndex((w) => w.week === week);
    const next = weeks[i + 1];
    return { from: weeks[i]?.from ?? end - 1, to: next ? next.from : end };
  }, [week, weeks, index.points, end]);
  // Full-resolution points once the week has loaded; the thinned season series until then.
  const points =
    week != null && weekLoad.status === "ok" ? weekLoad.data.points : index.points;
  const axis = useMemo(
    () => gameTimeAxis(index.windows, domain.from, domain.to, QUIET_RATE),
    [index.windows, domain],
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
  const colorOf = useMemo(() => {
    const out = new Map<number, string>();
    let n = 0;
    for (const p of pins) out.set(p, p === mine ? ME : PIN_HUES[n++ % PIN_HUES.length]);
    return out;
  }, [pins, mine]);
  const togglePin = useCallback(
    (team: number) => {
      const has = pins.includes(team);
      setPins(has ? pins.filter((p) => p !== team) : [...pins, team].slice(-MAX_PINS));
    },
    [pins],
  );

  // ---- the linked crosshair and hover
  const [cursor, setCursor] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const at = cursor != null ? pointAt(points, cursor) : (points[points.length - 1] ?? null);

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
        legend="Shaded bands are when the league's starters were on the field; quiet days are compressed. Tap a name or a line to compare."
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
          <Segmented
            label="Range"
            value={range}
            options={[
              { value: "season", label: "Season" },
              ...weeks.map((w) => ({ value: String(w.week), label: `W${w.week}`, hint: `Week ${w.week} at full resolution` })),
            ]}
            onChange={(v) => {
              setRange(v);
              setCursor(null);
            }}
          />
        </div>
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
                  style={{ background: color ?? "transparent", boxShadow: color ? undefined : `inset 0 0 0 1px ${MUTED}` }}
                />
                {shortLabel(team)}
              </button>
            );
          })}
        </div>
      </div>

      <div className="px-4 pb-3 pt-2 sm:px-5">
        <div className="flex h-5 items-center text-[11px] tabular text-chalk-500">
          {cursor != null ? momentLabel(cursor) : `Now · ${momentLabel(index.checkedAt)}`}
          {week == null && weeks.length ? (
            <span className="ml-2 text-chalk-600">
              · Week {weeks.filter((w) => w.from <= (cursor ?? end)).pop()?.week ?? weeks[0].week}
            </span>
          ) : null}
        </div>
        <div ref={wrapRef} className="space-y-1">
          {width > 0
            ? charts.map((c) => (
                <OddsChart
                  key={c.key}
                  chart={c}
                  width={width}
                  points={points}
                  teams={index.teams}
                  axis={axis}
                  domain={domain}
                  windows={index.windows}
                  pins={pins}
                  colorOf={colorOf}
                  hover={hover}
                  cursor={cursor}
                  at={at}
                  label={shortLabel}
                  fullLabel={label}
                  onCursor={setCursor}
                  onHover={setHover}
                  onPick={togglePin}
                />
              ))
            : null}
          {width > 0 ? <XAxis width={width} axis={axis} domain={domain} weeks={weeks} windows={index.windows} season={week == null} /> : null}
        </div>
      </div>
      <p className="border-t border-ink-700 px-4 py-2.5 text-[11px] text-chalk-600 sm:px-5">
        Recorded as often as every minute while the league&apos;s starters are playing and hourly otherwise; a point is
        kept whenever any team&apos;s figure moves half a point. Same simulation as the standings.
      </p>
    </Panel>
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
  pins,
  colorOf,
  hover,
  cursor,
  at,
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
  pins: number[];
  colorOf: Map<number, string>;
  hover: number | null;
  cursor: number | null;
  at: OddsPoint | null;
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

  const yMax = useMemo(() => {
    let max = 0;
    for (const p of visible) for (let i = 0; i < T; i++) max = Math.max(max, read(chart.key, p, i, T) ?? 0);
    return niceMax(max);
  }, [visible, chart.key, T]);
  const py = useCallback((v: number) => PAD_TOP + (1 - v / yMax) * (H - PAD_TOP - PAD_BOTTOM), [yMax]);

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
        if (v == null) continue;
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
            {label(teams[i])} {at ? pct(read(chart.key, at, i, T)) : "—"}
          </span>
        ))}
      </figcaption>
      <svg
        ref={svgRef}
        width={width}
        height={H}
        role="img"
        aria-label={`${chart.title}, every team over time`}
        className="block touch-pan-y select-none"
        onPointerMove={(e) => {
          const hit = locate(e);
          onCursor(hit?.t ?? null);
          onHover(hit?.nearest ?? null);
        }}
        onPointerLeave={() => {
          onCursor(null);
          onHover(null);
        }}
        onClick={(e) => {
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
        {/* Gridlines at 0, half and the top. */}
        {[0, yMax / 2, yMax].map((v) => (
          <g key={v}>
            <line x1={GUTTER} x2={width} y1={py(v)} y2={py(v)} stroke="#1e1e25" strokeWidth={1} />
            <text x={GUTTER - 6} y={py(v) + 3.5} textAnchor="end" fontSize={10} fill="#55555f" className="tabular">
              {Math.round(v * 100)}%
            </text>
          </g>
        ))}
        {/* The field, faint — then the pinned and hovered teams on top. */}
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
            strokeWidth={hover === i ? 2.5 : 1.75}
            strokeLinejoin="round"
          />
        ))}
        {/* The crosshair, and each shown team's dot on it. */}
        {cursor != null && at ? (
          <g pointerEvents="none">
            <line x1={px(cursor)} x2={px(cursor)} y1={PAD_TOP} y2={H - PAD_BOTTOM} stroke="#7a7a89" strokeWidth={1} />
            {shown.map((i) => {
              const v = read(chart.key, at, i, T);
              return v == null ? null : (
                <circle key={i} cx={px(cursor)} cy={py(v)} r={3} fill={colorOf.get(i) ?? "#f4f4f6"} />
              );
            })}
          </g>
        ) : null}
      </svg>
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
  // Week labels across a season, kickoff labels inside a week — thinned so
  // they never collide.
  const raw = season
    ? weeks.map((w, i) => {
        const to = weeks[i + 1]?.from ?? domain.to;
        return { x: (px(w.from) + px(to)) / 2, text: `W${w.week}`, tick: px(w.from) };
      })
    : windows
        .filter(([a, b]) => b > domain.from && a < domain.to)
        .map(([a]) => ({ x: px(Math.max(a, domain.from)), text: kickoffLabel(a), tick: px(Math.max(a, domain.from)) }));
  const gap = season ? 24 : 46;
  const labels: typeof raw = [];
  for (const l of raw) if (!labels.length || l.x - labels[labels.length - 1].x >= gap) labels.push(l);
  return (
    <svg width={width} height={18} className="block" aria-hidden>
      {labels.map((l) => (
        <g key={`${l.text}-${l.tick}`}>
          <line x1={l.tick} x2={l.tick} y1={0} y2={4} stroke="#3a3a46" />
          <text
            x={season ? l.x : l.tick + 2}
            y={14}
            fontSize={10}
            fill="#7a7a89"
            textAnchor={season ? "middle" : "start"}
            className="tabular"
          >
            {l.text}
          </text>
        </g>
      ))}
    </svg>
  );
}
