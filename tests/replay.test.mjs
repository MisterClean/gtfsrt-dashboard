import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EARLY, LATE, NO_REPORTS, ON_TIME, ReplayModel, latOf, lonOf, mercatorX, mercatorY, statusOf} from '../src/lib/replay.ts';

// A straight line north for about 2.2 km, with a bend vertex in the middle and
// three stops: at 0 m, 1100 m and 2200 m.
const path = [[-89.4, 43.07], [-89.4, 43.08], [-89.4, 43.09]];
const length = 2 * 0.01 * 111_320;
const data = (overrides = {}) => ({
  date: '2026-12-03',
  trips_scheduled: 3,
  routes: [{id: 'R', label: '2', long_name: '', color: '', text_color: ''}],
  patterns: [{route: 0, dir: 0, headsign: 'North', length_m: length, path, stops: [0, 1, 2], stop_s: [0, length / 2, length]}],
  stops: [{name: 'A', lat: 43.07, lon: -89.4}, {name: 'B', lat: 43.08, lon: -89.4}, {name: 'C', lat: 43.09, lon: -89.4}],
  trips: [
    {trip_id: 'T1', vehicle: '101', pattern: 0, sched_start: 25200, sched_end: 25800},
    {trip_id: 'T2', vehicle: '102', pattern: 0, sched_start: 27000, sched_end: 27600},
  ],
  // T1 leaves on time and loses five minutes by the end. T2 has a reporting gap before its last stop.
  offsets: Uint32Array.from([0, 3, 6]),
  stop: Uint16Array.from([0, 1, 2, 0, 1, 2]),
  observed: Int32Array.from([25200, 25500, 26100, 27000, 27300, 27600]),
  scheduled: Int32Array.from([25200, 25500, 25800, 27000, 27300, 27600]),
  s: Float32Array.from([0, length / 2, length, 0, length / 2, length]),
  gap: Uint8Array.from([0, 0, 0, 0, 0, 1]),
  ...overrides,
});

test('mercator conversions round-trip', () => {
  assert.ok(Math.abs(lonOf(mercatorX(-89.4)) + 89.4) < 1e-9);
  assert.ok(Math.abs(latOf(mercatorY(43.07)) - 43.07) < 1e-9);
});

test('a vehicle is at each stop when it passed it, and between them in between', () => {
  const model = new ReplayModel(data());
  assert.equal(model.first, 25200);
  assert.equal(model.last, 27600);
  const atStop = model.at(0, 25500);
  assert.ok(Math.abs(latOf(atStop.y) - 43.08) < 1e-6);
  assert.ok(Math.abs(atStop.s - length / 2) < 0.5);
  const halfway = model.at(0, 25800);
  assert.ok(Math.abs(latOf(halfway.y) - 43.085) < 1e-6);
  assert.equal(model.at(0, 25199), null);
  assert.equal(model.at(0, 26101), null);
});

test('deviation builds between passes, and status follows the on-time window', () => {
  const model = new ReplayModel(data());
  assert.equal(model.at(0, 25500).deviation, 0);
  assert.ok(Math.abs(model.at(0, 25800).deviation - 150) < 1e-6);
  assert.ok(Math.abs(model.at(0, 26100).deviation - 300) < 1e-6);
  assert.equal(statusOf(-61, false, -60, 300), EARLY);
  assert.equal(statusOf(0, false, -60, 300), ON_TIME);
  assert.equal(statusOf(300, false, -60, 300), LATE);
  assert.equal(statusOf(0, true, -60, 300), NO_REPORTS);
  assert.equal(model.at(1, 27500).gap, true);
});

test('speed averages the last minute and a half of movement', () => {
  const model = new ReplayModel(data());
  // T1 covers 1113 m in 300 s on its first half.
  const {speed} = model.at(0, 25400);
  assert.ok(Math.abs(speed - length / 2 / 300) < 0.01, String(speed));
});

test('the scheduled position runs ahead of a late vehicle', () => {
  const model = new ReplayModel(data());
  const ghost = model.scheduledAt(0, 25800);
  assert.ok(Math.abs(ghost.s - length) < 0.5);
  assert.ok(model.at(0, 25800).s < ghost.s);
});

test('past its last reported stop, the schedule carries on to the end of the line', () => {
  // T1 was seen at its first two stops only; the schedule had it at the last at 25800.
  const offsets = Uint32Array.from([0, 2, 5]);
  const model = new ReplayModel(data({
    offsets, stop: Uint16Array.from([0, 1, 0, 1, 2]), observed: Int32Array.from([25200, 25700, 27000, 27300, 27600]),
    scheduled: Int32Array.from([25200, 25500, 27000, 27300, 27600]), s: Float32Array.from([0, length / 2, 0, length / 2, length]),
    gap: Uint8Array.from([0, 0, 0, 0, 1]),
  }));
  assert.ok(Math.abs(model.scheduledAt(0, 25650).s - length * 0.75) < 0.5);
  assert.ok(Math.abs(model.scheduledAt(0, 26000).s - length) < 0.5);
  assert.ok(Math.abs(latOf(model.scheduledAt(0, 26000).y) - 43.09) < 1e-6);
  // Before its first pass, it waits at the first stop.
  assert.equal(model.scheduledAt(1, 26000).s, 0);
});

test('running lists only trips between their first and last pass', () => {
  const model = new ReplayModel(data());
  assert.deepEqual(model.running(25300), [0]);
  assert.deepEqual(model.running(26500), []);
  assert.deepEqual(model.running(27100), [1]);
});

test('a trail follows the route line, oldest first, ending at the vehicle', () => {
  const model = new ReplayModel(data());
  const points = [];
  model.trail(0, 25800, 600, (x, y, time) => points.push({lat: latOf(y), time}));
  assert.equal(points[0].time, 25200);
  assert.equal(points.at(-1).time, 25800);
  assert.ok(points.every((p, i) => i === 0 || p.time >= points[i - 1].time));
  assert.ok(points.some(p => Math.abs(p.lat - 43.08) < 1e-6), 'the trail passes the middle stop');
});

test('the day is counted minute by minute by status', () => {
  const model = new ReplayModel(data());
  const {from, minutes, counts} = model.statusByMinute(-60, 300);
  assert.equal(from, 25200);
  const at = (t, status) => counts[((t - from) / 60) * 4 + status];
  assert.equal(at(25200, ON_TIME), 1);
  assert.equal(at(26100, LATE), 1);
  assert.equal(at(26400, ON_TIME) + at(26400, LATE), 0);
  assert.equal(at(27540, NO_REPORTS), 1);
  assert.ok(minutes >= 41);
});
