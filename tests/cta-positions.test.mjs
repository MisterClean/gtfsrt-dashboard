import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {ctaFixesQuery} from '../src/engine/cta-positions.ts';

const positionFields = ['ts', 'route', 'vehicle_id', 'lat', 'lon'];
const hasDuckDb = spawnSync('duckdb', ['--version']).status === 0;

function project(fixture, query, inspect = 'SELECT * FROM fixes ORDER BY "fetch"') {
  const cwd = mkdtempSync(join(tmpdir(), 'almanac-cta-sql-'));
  try {
    const sql = `COPY (${fixture}) TO 'position.parquet' (FORMAT PARQUET);
      WITH fixes AS (${query}) ${inspect};`;
    const output = execFileSync('duckdb', ['-batch', '-json', '-c', sql], {cwd, encoding: 'utf8'});
    return JSON.parse(output);
  } finally {
    rmSync(cwd, {recursive: true, force: true});
  }
}

test('requires the documented shape and bounds the inputs that become SQL literals', () => {
  assert.throws(() => ctaFixesQuery(positionFields, 'position.parquet', 100, 200, 'train'), /approx/);
  assert.throws(() => ctaFixesQuery(positionFields.slice(1), 'position.parquet', 100, 200, 'bus'), /ts/);
  assert.throws(() => ctaFixesQuery(positionFields, 'x.parquet\'); SELECT 1; --', 100, 200, 'bus'), /alias/);
  assert.throws(() => ctaFixesQuery(positionFields, 'position.parquet', 100, 100, 'bus'), /time window/);
  assert.throws(() => ctaFixesQuery(positionFields, 'position.parquet', NaN, 200, 'bus'), /time window/);
});

test('bus fixes retain source identities, clocks, and overnight scheduled departures', {skip: !hasDuckDb}, () => {
  const fields = [...positionFields, 'pid', 'destination', 'vehicle_ts', 'sched_start_date', 'sched_start_sec'];
  const query = ctaFixesQuery(fields, 'position.parquet', 100, 200, 'bus');
  const rows = project(`SELECT * FROM (VALUES
    (99999, '8A', '0071', 41.5, -87.0, '0023', ' Hyde Park ', 97000, '2026-10-31', 99600),
    (100000, '8A', '0071', 41.5, -87.0, '0023', ' Hyde Park ', 98000, '2026-10-31', 99600),
    (200000, '8A', '0071', 41.5, -87.0, '0023', ' Hyde Park ', 196000, '2026-11-01', 900)
  ) AS source(${fields.join(', ')})`, query);
  assert.deepEqual(rows, [{
    fetch: 100, timestamp: 98, latitude: 41.5, longitude: -87,
    occupancy_status: -1, differential: 0, approximate: 0, trip_id: null, source_trip_key: '0023:hyde park',
    vehicle_id: '0071', route_id: '8A', start_date: '20261031', start_time: '27:40:00',
  }]);
});

test('train fixes keep repeated clock hours distinct and separate reused run numbers by line', {skip: !hasDuckDb}, () => {
  const first = Date.parse('2026-11-01T01:30:00-05:00');
  const second = Date.parse('2026-11-01T01:30:00-06:00');
  const query = ctaFixesQuery([...positionFields, 'approx'], 'position.parquet', first / 1000, (second + 1) / 1000, 'train');
  const rows = project(`SELECT * FROM (VALUES
    (${first}, 'g', '0071', 41.5, -87.0, 0),
    (${second}, 'p', '0071', NULL, -87.0, 1)
  ) AS source(${[...positionFields, 'approx'].join(', ')})`, query,
  `SELECT "fetch", timestamp, isnan(latitude) AS missing_lat, approximate, trip_id, source_trip_key, vehicle_id, route_id, start_time
    FROM fixes ORDER BY "fetch"`);
  assert.deepEqual(rows, [
    {fetch: first / 1000, timestamp: 0, missing_lat: false, approximate: 0, trip_id: null, source_trip_key: null, vehicle_id: 'g:0071', route_id: 'G', start_time: null},
    {fetch: second / 1000, timestamp: 0, missing_lat: true, approximate: 1, trip_id: null, source_trip_key: null, vehicle_id: 'p:0071', route_id: 'P', start_time: null},
  ]);
});
