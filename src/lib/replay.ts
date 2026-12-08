// One service day as moving vehicles. Each observed trip becomes a line through
// time along its route: its stop passes, with the route line's own bends between
// them. A vehicle's position between two passes is interpolated, so it moves at an
// even pace from stop to stop. The model knows nothing about drawing.
import type {ReplayData} from '../engine/types';

/** Schedule status of a vehicle at a moment. */
export const EARLY = 0;
export const ON_TIME = 1;
export const LATE = 2;
/** Between two passes with nothing observed in between. */
export const NO_REPORTS = 3;
export type Status = typeof EARLY | typeof ON_TIME | typeof LATE | typeof NO_REPORTS;

/** Seconds over which a vehicle's speed is averaged. Stop-to-stop speeds alone flicker. */
const SPEED_WINDOW_S = 90;

// ---- Web mercator, in MapLibre's 0..1 world square ---------------------------

export const mercatorX = (lon: number) => (lon + 180) / 360;
export function mercatorY(lat: number) {
  const sin = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}
export const lonOf = (x: number) => x * 360 - 180;
export const latOf = (y: number) => (360 / Math.PI) * Math.atan(Math.exp(Math.PI * (1 - 2 * y))) - 90;

/** A pattern's drawn line, with each vertex's distance in the pattern's own meters. */
interface Line {
  x: Float64Array;
  y: Float64Array;
  along: Float64Array;
}

/** A trip as a line through time. Times are seconds from the service origin. */
export interface TimedPath {
  x: Float64Array;
  y: Float64Array;
  /** Observed time at each vertex. */
  t: Float64Array;
  /** Scheduled time at each vertex. */
  due: Float64Array;
  /** Meters along the pattern. */
  s: Float64Array;
  /** 1 when nothing observed supports the movement into this vertex. */
  gap: Uint8Array;
}

/** Where one vehicle is at a moment. */
export interface Position {
  x: number;
  y: number;
  /** Seconds behind schedule at this point. Negative is early. */
  deviation: number;
  /** Meters per second over the last minute and a half. */
  speed: number;
  s: number;
  gap: boolean;
  /** Index of the path vertex at or before this moment. */
  vertex: number;
}

export function statusOf(deviation: number, gap: boolean, earlyS: number, lateS: number): Status {
  if (gap) return NO_REPORTS;
  return deviation < earlyS ? EARLY : deviation >= lateS ? LATE : ON_TIME;
}

/** The last index in `values[from, to)` whose value is at or before `target`, or `from - 1`. */
function lastAtOrBefore(values: ArrayLike<number>, target: number, from: number, to: number) {
  let low = from;
  let high = to;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] <= target) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

const METERS_PER_DEGREE = 111_320;

function lineOf(path: [number, number][], length: number): Line {
  const count = path.length;
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const along = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    const [lon, lat] = path[i];
    x[i] = mercatorX(lon);
    y[i] = mercatorY(lat);
    if (i > 0) {
      const [lon0, lat0] = path[i - 1];
      const dx = (lon - lon0) * Math.cos((((lat + lat0) / 2) * Math.PI) / 180) * METERS_PER_DEGREE;
      const dy = (lat - lat0) * METERS_PER_DEGREE;
      along[i] = along[i - 1] + Math.hypot(dx, dy);
    }
  }
  // The drawn line is simplified and a little shorter than the shape the stops were
  // placed on. Stretching it to the pattern's length keeps each stop where it belongs.
  const total = along[count - 1];
  if (total > 0 && length > 0) {
    const scale = length / total;
    for (let i = 0; i < count; i += 1) along[i] *= scale;
  }
  return {x, y, along};
}

function pointOn(line: Line, s: number): [number, number] {
  const count = line.along.length;
  const i = Math.max(0, Math.min(count - 2, lastAtOrBefore(line.along, s, 0, count)));
  const span = line.along[i + 1] - line.along[i];
  const f = span > 0 ? Math.max(0, Math.min(1, (s - line.along[i]) / span)) : 0;
  return [line.x[i] + (line.x[i + 1] - line.x[i]) * f, line.y[i] + (line.y[i + 1] - line.y[i]) * f];
}

export class ReplayModel {
  readonly data: ReplayData;
  /** First and last observed pass of each trip. */
  readonly starts: Int32Array;
  readonly ends: Int32Array;
  /** The day's first and last observed passes. */
  readonly first: number;
  readonly last: number;
  private lines: (Line | undefined)[];
  private paths: (TimedPath | undefined)[];
  /** Trip indexes in order of their last pass, for finding who is running without scanning the day. */
  private longest = 0;

  constructor(data: ReplayData) {
    this.data = data;
    const count = data.trips.length;
    this.starts = new Int32Array(count);
    this.ends = new Int32Array(count);
    let first = Infinity;
    let last = -Infinity;
    for (let i = 0; i < count; i += 1) {
      this.starts[i] = data.observed[data.offsets[i]];
      this.ends[i] = data.observed[data.offsets[i + 1] - 1];
      first = Math.min(first, this.starts[i]);
      last = Math.max(last, this.ends[i]);
      this.longest = Math.max(this.longest, this.ends[i] - this.starts[i]);
    }
    this.first = Number.isFinite(first) ? first : 0;
    this.last = Number.isFinite(last) ? last : 0;
    this.lines = new Array(data.patterns.length);
    this.paths = new Array(count);
  }

  get tripCount() {
    return this.data.trips.length;
  }

  line(pattern: number): Line {
    let line = this.lines[pattern];
    if (!line) {
      const meta = this.data.patterns[pattern];
      line = lineOf(meta.path, meta.length_m);
      this.lines[pattern] = line;
    }
    return line;
  }

  /** A pattern's line between two distances, as mercator points. */
  stretch(pattern: number, s0: number, s1: number): [number, number][] {
    const line = this.line(pattern);
    const [low, high] = s0 <= s1 ? [s0, s1] : [s1, s0];
    const points: [number, number][] = [pointOn(line, low)];
    for (let j = 0; j < line.along.length; j += 1) {
      if (line.along[j] > low && line.along[j] < high) points.push([line.x[j], line.y[j]]);
    }
    points.push(pointOn(line, high));
    return points;
  }

  /** Mercator position of a pattern stop. */
  stopPoint(pattern: number, index: number): [number, number] {
    return pointOn(this.line(pattern), this.data.patterns[pattern].stop_s[index]);
  }

  /** Every trip running at `t`, in order of when it started. */
  running(t: number, out: number[] = []) {
    out.length = 0;
    // Trips are sorted by start, so only those that began within the longest trip's length can still be going.
    const end = lastAtOrBefore(this.starts, t, 0, this.starts.length) + 1;
    const begin = Math.max(0, lastAtOrBefore(this.starts, t - this.longest - 1, 0, end) + 1);
    for (let i = begin; i < end; i += 1) {
      if (this.ends[i] >= t) out.push(i);
    }
    return out;
  }

  /** The trip as a line through time, built on first use. */
  path(trip: number): TimedPath {
    const cached = this.paths[trip];
    if (cached) return cached;
    const {data} = this;
    const pattern = data.trips[trip].pattern;
    const line = this.line(pattern);
    const a = data.offsets[trip];
    const b = data.offsets[trip + 1];
    const xs: number[] = [];
    const ys: number[] = [];
    const ts: number[] = [];
    const dues: number[] = [];
    const ss: number[] = [];
    const gaps: number[] = [];
    let j = 0;
    for (let k = a; k < b; k += 1) {
      const s0 = data.s[k];
      const [x0, y0] = pointOn(line, s0);
      xs.push(x0);
      ys.push(y0);
      ts.push(data.observed[k]);
      dues.push(data.scheduled[k]);
      ss.push(s0);
      gaps.push(data.gap[k]);
      if (k + 1 >= b) break;
      const s1 = data.s[k + 1];
      if (s1 <= s0) continue;
      // The route line's bends between this pass and the next, at an even pace.
      while (j < line.along.length && line.along[j] <= s0) j += 1;
      for (let v = j; v < line.along.length && line.along[v] < s1; v += 1) {
        const f = (line.along[v] - s0) / (s1 - s0);
        xs.push(line.x[v]);
        ys.push(line.y[v]);
        ts.push(data.observed[k] + f * (data.observed[k + 1] - data.observed[k]));
        dues.push(data.scheduled[k] + f * (data.scheduled[k + 1] - data.scheduled[k]));
        ss.push(line.along[v]);
        gaps.push(data.gap[k + 1]);
      }
    }
    const path: TimedPath = {
      x: Float64Array.from(xs), y: Float64Array.from(ys), t: Float64Array.from(ts),
      due: Float64Array.from(dues), s: Float64Array.from(ss), gap: Uint8Array.from(gaps),
    };
    this.paths[trip] = path;
    return path;
  }

  /** Where a trip's vehicle is at `t`, or null outside its observed run. */
  at(trip: number, t: number, out?: Position): Position | null {
    if (t < this.starts[trip] || t > this.ends[trip]) return null;
    const path = this.path(trip);
    const count = path.t.length;
    const i = Math.max(0, lastAtOrBefore(path.t, t, 0, count));
    const result = out ?? ({} as Position);
    result.vertex = i;
    if (i >= count - 1) {
      result.x = path.x[count - 1];
      result.y = path.y[count - 1];
      result.deviation = path.t[count - 1] - path.due[count - 1];
      result.s = path.s[count - 1];
      result.gap = false;
    } else {
      const span = path.t[i + 1] - path.t[i];
      const f = span > 0 ? (t - path.t[i]) / span : 1;
      result.x = path.x[i] + (path.x[i + 1] - path.x[i]) * f;
      result.y = path.y[i] + (path.y[i + 1] - path.y[i]) * f;
      result.s = path.s[i] + (path.s[i + 1] - path.s[i]) * f;
      result.deviation = t - (path.due[i] + (path.due[i + 1] - path.due[i]) * f);
      result.gap = path.gap[i + 1] === 1;
    }
    const since = Math.max(this.starts[trip], t - SPEED_WINDOW_S);
    result.speed = t - since >= 20 ? (result.s - this.distanceAt(path, since)) / (t - since) : this.linkSpeed(path, i);
    return result;
  }

  private distanceAt(path: TimedPath, t: number) {
    const count = path.t.length;
    const i = Math.max(0, lastAtOrBefore(path.t, t, 0, count));
    if (i >= count - 1) return path.s[count - 1];
    const span = path.t[i + 1] - path.t[i];
    return path.s[i] + (path.s[i + 1] - path.s[i]) * (span > 0 ? (t - path.t[i]) / span : 1);
  }

  /** Speed over the stretch from vertex `i` to the next. */
  linkSpeed(path: TimedPath, i: number) {
    const next = Math.min(i + 1, path.t.length - 1);
    const span = path.t[next] - path.t[i];
    return span > 0 ? (path.s[next] - path.s[i]) / span : 0;
  }

  /** Where the schedule had the trip at `t`, clamped to its first and last observed stops. */
  scheduledAt(trip: number, t: number): {x: number; y: number; s: number} {
    const path = this.path(trip);
    const count = path.due.length;
    const i = lastAtOrBefore(path.due, t, 0, count);
    // Outside the stops it was seen passing, the schedule still runs from the first stop to the last.
    if (i < 0 || i >= count - 1) {
      const info = this.data.trips[trip];
      const before = i < 0;
      const edge = before ? 0 : count - 1;
      const endS = before ? 0 : this.data.patterns[info.pattern].length_m;
      const endDue = before ? info.sched_start : info.sched_end;
      const f = endDue === path.due[edge] ? 0 : Math.max(0, Math.min(1, (t - path.due[edge]) / (endDue - path.due[edge])));
      if (f <= 0 || endS === path.s[edge]) return {x: path.x[edge], y: path.y[edge], s: path.s[edge]};
      const along = path.s[edge] + (endS - path.s[edge]) * f;
      const [x, y] = pointOn(this.line(info.pattern), along);
      return {x, y, s: along};
    }
    const span = path.due[i + 1] - path.due[i];
    const f = span > 0 ? (t - path.due[i]) / span : 1;
    return {
      x: path.x[i] + (path.x[i + 1] - path.x[i]) * f,
      y: path.y[i] + (path.y[i + 1] - path.y[i]) * f,
      s: path.s[i] + (path.s[i + 1] - path.s[i]) * f,
    };
  }

  /**
   * The trip's trail over `[t - length, t]`: the vertices it passed, with the moment it
   * passed each. `visit` is called oldest first, ending at the vehicle itself.
   */
  trail(trip: number, t: number, length: number, visit: (x: number, y: number, time: number, vertex: number) => void) {
    const end = Math.min(t, this.ends[trip]);
    const begin = Math.max(this.starts[trip], t - length);
    if (end < begin) return;
    const path = this.path(trip);
    const count = path.t.length;
    const from = Math.max(0, lastAtOrBefore(path.t, begin, 0, count));
    const point = (time: number, i: number) => {
      if (i >= count - 1) return visit(path.x[count - 1], path.y[count - 1], time, count - 1);
      const span = path.t[i + 1] - path.t[i];
      const f = span > 0 ? Math.max(0, Math.min(1, (time - path.t[i]) / span)) : 1;
      visit(path.x[i] + (path.x[i + 1] - path.x[i]) * f, path.y[i] + (path.y[i + 1] - path.y[i]) * f, time, i);
    };
    point(begin, from);
    for (let i = from + 1; i < count && path.t[i] < end; i += 1) visit(path.x[i], path.y[i], path.t[i], i);
    point(end, Math.max(0, lastAtOrBefore(path.t, end, 0, count)));
  }

  /**
   * Vehicles in service through the day by schedule status, one row per minute from
   * `from` (a whole minute). Counts are `[early, on time, late, no reports]`.
   */
  statusByMinute(earlyS: number, lateS: number) {
    const from = Math.floor(this.first / 60) * 60;
    const minutes = Math.max(1, Math.ceil((this.last - from) / 60) + 1);
    const counts = new Uint16Array(minutes * 4);
    const {data} = this;
    for (let trip = 0; trip < data.trips.length; trip += 1) {
      const a = data.offsets[trip];
      const b = data.offsets[trip + 1];
      let k = a;
      const firstMinute = Math.ceil((this.starts[trip] - from) / 60);
      const lastMinute = Math.floor((this.ends[trip] - from) / 60);
      for (let m = firstMinute; m <= lastMinute; m += 1) {
        const t = from + m * 60;
        while (k + 1 < b && data.observed[k + 1] <= t) k += 1;
        let deviation = data.observed[k] - data.scheduled[k];
        let gap = false;
        if (k + 1 < b) {
          const span = data.observed[k + 1] - data.observed[k];
          const f = span > 0 ? (t - data.observed[k]) / span : 1;
          deviation += f * (data.observed[k + 1] - data.scheduled[k + 1] - deviation);
          gap = data.gap[k + 1] === 1;
        }
        counts[m * 4 + statusOf(deviation, gap, earlyS, lateS)] += 1;
      }
    }
    return {from, minutes, counts};
  }
}
