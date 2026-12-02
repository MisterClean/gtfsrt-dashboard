import {CHICAGO_POSITIONS, MAX_METADATA_BYTES, archiveObjectURL, enforceObjectSize} from './contracts.js';
import type {Feed} from './types.ts';

export const CHICAGO_ARCHIVE_ID = 'chicago-transit-alerts';
export const CTA_SCHEDULE_URL = 'https://www.transitchicago.com/downloads/sch_data/google_transit.zip';
export const CHICAGO_TIMEZONE = 'America/Chicago';
export const CHICAGO_FEEDS = {bus: 'cta-bus', train: 'cta-rail'} as const;
export type ChicagoMode = keyof typeof CHICAGO_FEEDS;

const modes = Object.keys(CHICAGO_FEEDS) as ChicagoMode[];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function epoch(value: unknown) {
  return typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) / 1000 : NaN;
}

function invalid(): never {
  throw new Error('Chicago Transit Alerts returned an invalid positions manifest.');
}

export function chicagoPointer(pointer: unknown) {
  if (!isRecord(pointer) || pointer.manifest_version !== 2 || !isHash(pointer.sha256) ||
      !isCount(pointer.bytes) || pointer.bytes === 0 || pointer.bytes > MAX_METADATA_BYTES ||
      pointer.path !== `positions/manifests/${pointer.sha256}.json`) return invalid();
  return {url: archiveObjectURL(CHICAGO_POSITIONS, `manifests/${pointer.sha256}.json`), sha256: pointer.sha256, bytes: pointer.bytes};
}

export interface PositionGap { start: number; end: number; note: string; reduced: boolean }
interface ChicagoFile { url: string; sha256: string; bytes: number; rows: number }
interface ChicagoFeed { files: Map<string, ChicagoFile>; gaps: PositionGap[] }

export function chicagoManifest(manifest: unknown) {
  if (!isRecord(manifest) || manifest.manifest_version !== 2 || manifest.schema_version !== 2 ||
      manifest.timezone !== CHICAGO_TIMEZONE || manifest.format !== 'parquet' ||
      !Array.isArray(manifest.days) || !Array.isArray(manifest.known_gaps)) return invalid();
  const feeds: Record<ChicagoMode, ChicagoFeed> = {
    bus: {files: new Map(), gaps: []},
    train: {files: new Map(), gaps: []},
  };
  const dates = new Set<string>();
  for (const entry of manifest.days) {
    if (!isRecord(entry) || !isDate(entry.date) || !isRecord(entry.files) || dates.has(entry.date)) return invalid();
    const {date, files} = entry;
    dates.add(date);
    for (const mode of modes) {
      const file = files[mode];
      if (file == null) continue;
      if (!isRecord(file) || file.format !== 'parquet' || file.schema_version !== 2 || !isHash(file.sha256) ||
          !isCount(file.bytes) || !isCount(file.rows)) return invalid();
      const path = `${mode}/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}.${file.sha256}.parquet`;
      if (file.path !== `positions/${path}`) return invalid();
      const url = archiveObjectURL(CHICAGO_POSITIONS, path);
      feeds[mode].files.set(date, {url, sha256: file.sha256, bytes: enforceObjectSize(file.bytes, 'Chicago positions file'), rows: file.rows});
    }
  }
  for (const entry of manifest.known_gaps) {
    if (!isRecord(entry) || !Array.isArray(entry.feeds) || typeof entry.note !== 'string') return invalid();
    const start = epoch(entry.start), end = epoch(entry.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return invalid();
    for (const mode of modes) {
      if (entry.feeds.includes(mode)) feeds[mode].gaps.push({start, end, note: entry.note, reduced: /^reduced polling\b/i.test(entry.note)});
    }
  }
  for (const {gaps} of Object.values(feeds)) gaps.sort((a, b) => a.start - b.start || a.end - b.end || a.note.localeCompare(b.note));
  return feeds;
}

export function chicagoCatalog(feeds: ReturnType<typeof chicagoManifest>): Feed[] {
  return modes.flatMap(mode => {
    const files = feeds[mode].files;
    const dates = [...files.keys()].sort();
    if (!dates.length) return [];
    return [{
      base64url: CHICAGO_FEEDS[mode], agency_id: 'cta', agency_name: 'Chicago Transit Authority',
      system_id: mode === 'bus' ? 'bus' : 'rail', system_name: mode === 'bus' ? 'Bus' : 'Rail',
      feed_type: 'vehicle_positions', date_min: dates[0], date_max: dates[dates.length - 1],
      total_records: [...files.values()].reduce((sum, file) => sum + file.rows, 0),
      total_bytes: [...files.values()].reduce((sum, file) => sum + file.bytes, 0),
      schedule_url: CTA_SCHEDULE_URL,
    }];
  });
}
