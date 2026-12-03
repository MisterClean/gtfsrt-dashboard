// One place for the rules that decide whether a figure is shown, flagged or withheld,
// and for the definitions printed beside each headline number. Views must use these
// helpers rather than their own cut-offs. docs/metrics.md ("Sample sizes and partial
// days") documents the same values.
import type {DayRow, Overview} from '../engine/types';
import {usesSchedule} from '../engine/method.ts';

/** Fewer events than this and a share is withheld ("too few trips"). Sampling error exceeds 10 points at 50%. */
export const MIN_EVENTS = 20;
/** Below this a shown share carries a "low sample" flag. About 5 points of error at 50%. */
export const SOLID_EVENTS = 100;
/** Days selected before a resampled interval means anything. Mirrors crates/core intervals.minimum_days. */
export const MIN_DAYS_FOR_INTERVAL = 5;
/** An hour has real service when it carries at least this share of the median operating hour. */
export const SERVICE_HOUR_SHARE = 0.5;
/** Share of realtime position reports that must match scheduled trips for on-time and trip metrics to show at all. */
export const MIN_MATCH_TO_SHOW = 0.25;
/** At or above this match rate nothing is flagged. Mirrors NOTE_TRIP_MATCH in the worker. */
export const FULL_MATCH = 0.8;

export const TOO_FEW = 'too few trips';

export type SampleState = 'withheld' | 'low' | 'ok';

export function sampleState(n: number | null | undefined): SampleState {
  if (n === null || n === undefined || !(n >= MIN_EVENTS)) return 'withheld';
  return n < SOLID_EVENTS ? 'low' : 'ok';
}

/** True when a figure over n events may be shown at all (tables, rankings, headlines). */
export const isShown = (n: number | null | undefined) => sampleState(n) !== 'withheld';
/** True when n is enough for a figure that stands alone, such as one hour of the day. */
export const isSolid = (n: number | null | undefined) => sampleState(n) === 'ok';

/** part / whole, or null when whole is too small to report. */
export function share(part: number, whole: number): number | null {
  return isShown(whole) ? part / whole : null;
}

/** Wilson score interval for a proportion. z = 1.96 gives 95%. */
export function wilson(successes: number, n: number, z = 1.96): [number, number] | null {
  if (!(n > 0) || successes < 0 || successes > n) return null;
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** "n = 1,204", "n = 60, low sample", or "too few trips (n = 12)". */
export function sampleText(n: number): string {
  const count = n.toLocaleString('en-US');
  if (!isShown(n)) return `${TOO_FEW} (n = ${count})`;
  return `n = ${count}${sampleState(n) === 'low' ? ', low sample' : ''}`;
}

// ---- Definitions, printed beside the numbers they describe -----------------

export const DEFINITIONS = {
  ontime: (early: string, late: string) => `Share of passenger stop events from ${early} to ${late} at timepoints. GPS estimates departure for pickups and arrival for drop-off-only calls and the final stop. If the trip has no marked passenger timepoints, all passenger stops count.`,
  ontimeStops: 'Share of all stop passes inside the on-time window, not only timepoints, so it can disagree with route and network figures.',
  speed: 'Distance travelled divided by measured time, including stops and signals. For matched trips this covers the first pickup through the final drop-off.',
  scheduledSpeed: 'Speed implied by the timetable. Scheduled dwell is not counted, which flatters the schedule on long-hold routes.',
  observed: 'Scheduled trips with at least half their passenger distance observed, divided by all scheduled passenger trips. A missing trip may be a cancellation, a feed gap or a trip ID that does not match.',
  headways: 'Frequent service only: stops and times the schedule serves every 15 minutes or better.',
  bunched: 'Vehicles arriving within a quarter of the scheduled headway of the one before. Frequent service only.',
  excessWait: 'Average wait implied by actual headways minus the wait the schedule promises, for a rider arriving at random. Frequent service only. Missing trips lengthen it.',
  gapFloor: 'A floor: gaps longer than the larger of an hour or four scheduled headways are dropped, so the true share is at least this.',
} as const;

// ---- Which days can support schedule-based metrics ------------------------

export type ScheduleMode = 'full' | 'partial' | 'suppressed' | 'gps';

export interface Coverage {
  mode: ScheduleMode;
  /** Lowest reported share of position reports with trip matches on days using the schedule. */
  matchRate: number | null;
  /** Days with speeds only because no schedule could be joined. */
  gpsDays: number;
  days: number;
}

type DayCoverage = Pick<DayRow, 'trips_scheduled' | 'on_time' | 'trip_match' | 'method'>;

/** Older cached days can lack the recorded method. */
export const isGpsDay = (day: Pick<DayCoverage, 'trips_scheduled' | 'on_time' | 'method'>) =>
  day.method ? !usesSchedule(day.method) : day.trips_scheduled === 0 && day.on_time.total === 0;

/**
 * How far the selected days can support on-time, trip and headway figures.
 * gps: no day joined a schedule. suppressed: match rate below MIN_MATCH_TO_SHOW.
 * partial: some days GPS-only, or match rate below FULL_MATCH. full: no caveat.
 */
export function coverageOf(overview: {days: readonly DayCoverage[]} | null | undefined): Coverage {
  const days = overview?.days ?? [];
  if (!days.length) return {mode: 'full', matchRate: null, gpsDays: 0, days: 0};
  const scheduleDays = days.filter(day => !isGpsDay(day));
  const gpsDays = days.length - scheduleDays.length;
  const rates = scheduleDays.map(day => day.trip_match).filter((r): r is number => typeof r === 'number');
  const matchRate = rates.length ? Math.min(...rates) : null;
  let mode: ScheduleMode = 'full';
  if (gpsDays === days.length) mode = 'gps';
  else if (matchRate !== null && matchRate < MIN_MATCH_TO_SHOW) mode = 'suppressed';
  else if (gpsDays > 0 || (matchRate !== null && matchRate < FULL_MATCH)) mode = 'partial';
  return {mode, matchRate, gpsDays, days: days.length};
}

/** True when on-time, trip-share and headway figures must not be shown as numbers. */
export const scheduleSuppressed = (c: Coverage) => c.mode === 'gps' || c.mode === 'suppressed';

export const scheduleDayCount = (c: Coverage) => c.days - c.gpsDays;

export function coverageNote(c: Coverage): string | null {
  const rate = c.matchRate === null ? '' : `${Math.round(c.matchRate * 100)}%`;
  switch (c.mode) {
    case 'gps':
      return 'These days show route-labelled GPS speeds. Without a scheduled trip match, speeds can include travel to or from passenger service.';
    case 'suppressed':
      return `Only ${rate} of realtime observations match scheduled trips, below the ${Math.round(MIN_MATCH_TO_SHOW * 100)}% needed. On-time, trip and headway figures are withheld because a subset this small is not representative. Speeds are unaffected.`;
    case 'partial':
      return c.gpsDays > 0
        ? `${c.gpsDays} of ${c.days} days use GPS-only speeds, which can include travel to or from passenger service. On-time, trip and passenger service-hour figures cover the days with schedule matches.`
        : `Partial: only ${rate} of realtime observations match scheduled trips, so on-time and trip figures describe the matched trips only.`;
    default:
      return null;
  }
}

// ---- Choosing hours for headlines -------------------------------------------

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Hours fit to name in a "worst hour" headline: enough events to trust, and service
 * weight of at least SERVICE_HOUR_SHARE of the median operating hour, so a lone
 * overnight run cannot be called the slowest or least reliable hour.
 */
export function headlineHours<T>(rows: readonly T[], weight: (row: T) => number, events: (row: T) => number): T[] {
  const weights = rows.map(weight).filter(w => w > 0);
  if (!weights.length) return [];
  const floor = median(weights) * SERVICE_HOUR_SHARE;
  return rows.filter(row => weight(row) >= floor && isShown(events(row)));
}
