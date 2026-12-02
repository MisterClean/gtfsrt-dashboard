type CtaMode = 'bus' | 'train';

const railRouteIds = ['Red', 'Blue', 'Brn', 'G', 'Org', 'P', 'Pink', 'Y'];

/** Projects a Chicago Transit Alerts partition into the engine's Arrow batch contract. */
export function ctaFixesQuery(columns: string[], alias: string, startEpoch: number, endEpoch: number, mode: CtaMode) {
  if (!/^[a-zA-Z0-9_.]+\.parquet$/.test(alias)) throw new Error('Unexpected archive alias.');
  const start = startEpoch * 1000;
  const end = endEpoch * 1000;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) {
    throw new Error('Invalid Chicago Transit Alerts position time window.');
  }
  const names = new Set(columns);
  const rail = mode === 'train';
  const required = ['ts', 'route', 'vehicle_id', 'lat', 'lon'];
  if (rail) required.push('approx');
  for (const name of required) {
    if (!names.has(name)) throw new Error(`Chicago Transit Alerts ${mode} positions lack the ${name} column.`);
  }

  // Historical train files have no position clock. A zero timestamp asks the
  // engine to use poll time and count the fallback.
  const reportTime = names.has('vehicle_ts') ? 'COALESCE(vehicle_ts::DOUBLE / 1000.0, 0)' : '0::DOUBLE';
  const approximate = rail ? 'CASE WHEN approx = 0 THEN 0 ELSE 1 END' : '0';
  const route = rail
    ? `CASE route ${railRouteIds.map(id => `WHEN '${id.toLowerCase()}' THEN '${id}'`).join(' ')} ELSE route END`
    : 'route';
  // Train run numbers are only unique within each line.
  const vehicle = rail
    ? "CASE WHEN route <> '' AND vehicle_id <> '' THEN route || ':' || vehicle_id END"
    : "NULLIF(vehicle_id, '')";
  const busField = (name: string, type: string) => !rail && names.has(name) ? `TRY_CAST(${name} AS ${type})` : `NULL::${type}`;
  const pattern = busField('pid', 'VARCHAR');
  const destination = busField('destination', 'VARCHAR');
  const date = busField('sched_start_date', 'DATE');
  const seconds = busField('sched_start_sec', 'BIGINT');
  // Bus Tracker carries a pattern and destination rather than a GTFS trip ID.
  // The bus matcher consumes these with the separately reported start fields.
  const sourceTrip = rail ? 'NULL::VARCHAR' : `COALESCE(${pattern}, '') || ':' || COALESCE(lower(trim(${destination})), '')`;
  const startTime = rail ? 'NULL::VARCHAR' : `CASE WHEN ${seconds} >= 0
    THEN printf('%02d:%02d:%02d', ${seconds} // 3600, (${seconds} // 60) % 60, ${seconds} % 60) END`;

  return `SELECT ts::DOUBLE / 1000.0 AS fetch,
  ${reportTime} AS timestamp,
  COALESCE(TRY_CAST(lat AS FLOAT), 'nan'::FLOAT) AS latitude,
  COALESCE(TRY_CAST(lon AS FLOAT), 'nan'::FLOAT) AS longitude,
  -1::TINYINT AS occupancy_status, 0::TINYINT AS differential,
  (${approximate})::TINYINT AS approximate,
  NULL::VARCHAR AS trip_id,
  ${sourceTrip} AS source_trip_key,
  ${vehicle} AS vehicle_id,
  NULLIF(${route}, '') AS route_id,
  strftime(${date}, '%Y%m%d') AS start_date,
  ${startTime} AS start_time
FROM read_parquet('${alias}')
WHERE ts >= ${start} AND ts < ${end}`;
}
