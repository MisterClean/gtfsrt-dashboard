import {ALMANAC_R2} from '../engine/contracts.js';

export const fileLabels = {
  vehicle_positions: 'Vehicle positions',
  trip_updates: 'Trip updates',
  service_alerts: 'Service alerts',
  trip_modifications: 'Trip modifications',
  shapes: 'Realtime shapes',
} as const;

export interface ArchiveExample {
  agency: string;
  name: string;
  date: string;
  table: keyof typeof fileLabels;
  base: string;
  url: string;
  // Used to distinguish two feeds of the same type in an agency-day manifest.
  feedKey?: string;
}

const generation = '007991ebf76d0c55199735c1ad49e8c8aa96219dd91687fe9b649e459d88f33b';
const sampleFeed = 'aHR0cHM6Ly9ydC5zY21ldHJvLm9yZy9ndGZzcnQvdmVoaWNsZXM';
const date = '2026-11-24';

export const sample: ArchiveExample = {
  agency: 'santa-cruz', name: 'Santa Cruz METRO', date, table: 'vehicle_positions', base: ALMANAC_R2,
  url: `${ALMANAC_R2}generations/${generation}/vehicle_positions/date=${date}/base64url=${sampleFeed}/data.parquet`,
};

// Distinct vehicle_id per UTC fetch hour in the immutable file above.
// The DuckDB example on the landing page reproduces these 24 values.
export const vehiclesByHour = [67, 61, 62, 70, 62, 54, 40, 33, 23, 21, 10, 3, 13, 32, 53, 59, 64, 63, 63, 69, 72, 69, 73, 72];

// A complete local service day with a matching published schedule for the app walkthrough.
export const browserSample = {
  agency: 'sbmtd', name: 'Santa Barbara MTD', date: '2026-11-24',
  feedKey: 'aHR0cHM6Ly9idXN0cmFja2VyLnNibXRkLmdvdi9ndGZzcnQvdmVoaWNsZXM',
};
