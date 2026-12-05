import {ALMANAC_R2, ARCHIVE, CHICAGO_POSITIONS, DEFAULT_ARCHIVE_ID, MAX_METADATA_BYTES, archiveObjectURL, enforceObjectSize} from './contracts.js';
import {CHICAGO_ARCHIVE_ID, CHICAGO_FEEDS, CHICAGO_TIMEZONE, CTA_SCHEDULE_URL, chicagoCatalog, chicagoManifest, chicagoPointer, type PositionGap} from './chicago.ts';
import {ctaFixesQuery} from './cta-positions.ts';
import type {ArchiveInfo, Feed, FeedRef} from './types.ts';

export interface ArchiveObject {
  url: string;
  credentials: RequestCredentials;
  /** The committed size, when published by the archive. */
  bytes?: number;
  /** SHA-256 from the immutable position manifest. */
  sha256?: string;
  rows?: number;
  /** Coverage before the first observed poll is unknown on the initial partition. */
  firstPartition?: boolean;
}

type ResolveObject = (path: string) => ArchiveObject;

export interface FeedArchive {
  committed?: true;
  position(partitionDate: string): Promise<ArchiveObject | null>;
  /** Most archives partition by UTC date. Local files follow the agency's calendar. */
  localPartitions?: true;
  /** An alternate input schema projected to the engine's position columns. */
  positionQuery?: (columns: string[], alias: string, start: number, end: number) => string;
  positionGaps?: () => Promise<PositionGap[]>;
  /** Whole-object verification for hosts without browser-visible byte-range headers. */
  wholePositions?: true;
  /** Realtime data without GTFS trip IDs may use an explicit schedule matching policy. */
  tripMatching?: 'cta-bus' | 'unavailable';
  routeType?: number;
  /** Resolve gtfsrt.io-compatible static tables, when this source publishes them. */
  schedule: ResolveObject | null;
  scheduleUrl?: string;
  timezone?: string;
}

export interface ArchiveSource {
  info: ArchiveInfo;
  catalog(): Promise<Feed[]>;
  open(feed: Feed, signal: AbortSignal): FeedArchive;
}

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FEED_KEY = /^[A-Za-z0-9_-]{1,2048}$/;
const SHA256 = /^[a-f0-9]{64}$/;
export const ALMANAC_ARCHIVE_ID = 'gtfsrt-archive';
export const REALTIME_TABLES = ['vehicle_positions', 'trip_updates', 'service_alerts'] as const;

/** The original archive retains its existing IndexedDB keys. */
export function scopedFeedKey({sourceId, feedKey}: FeedRef) {
  if (typeof sourceId !== 'string' || typeof feedKey !== 'string' || !SOURCE_ID.test(sourceId) || !FEED_KEY.test(feedKey)) {
    throw new Error('Invalid archive or feed ID.');
  }
  return sourceId === DEFAULT_ARCHIVE_ID ? feedKey : `${sourceId}/${feedKey}`;
}

function objectResolver(root: string, credentials: RequestCredentials): ResolveObject {
  return path => ({url: archiveObjectURL(root, path), credentials});
}

export function fetchArchive(object: ArchiveObject, init: RequestInit = {}, timeout = 30_000) {
  return fetch(object.url, {
    ...init, signal: withTimeout(init.signal, timeout),
    credentials: object.credentials, redirect: 'error', referrerPolicy: 'no-referrer',
  });
}

function withTimeout(signal: AbortSignal | null | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  // Older Safari and Firefox need a manual merge.
  const merged = new AbortController();
  for (const source of [signal, timeout]) {
    if (source.aborted) merged.abort(source.reason);
    else source.addEventListener('abort', () => merged.abort(source.reason), {once: true});
  }
  return merged.signal;
}

export function rangeValidator(object: ArchiveObject, size: number) {
  let etag: string | null | undefined;
  return (response: Response, first: number, last: number) => {
    const current = response.headers.get('etag');
    if (response.status !== 206 || (object.sha256 &&
        (response.headers.get('content-range') !== `bytes ${first}-${last}/${size}` ||
         (object.url.startsWith(ALMANAC_R2) && (!current || current.startsWith('W/'))) ||
         (etag !== undefined && etag !== current)))) {
      void response.body?.cancel().catch(() => {});
      throw new Error('The archive returned an invalid or inconsistent byte range.');
    }
    etag = current;
  };
}

export async function verifyArchiveDigest(object: ArchiveObject, file: Blob) {
  if (!object.sha256) return;
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  const digest = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  if (digest !== object.sha256) throw new Error('The archive file failed its SHA-256 check.');
}

export function readBlob(response: Response, maxBytes: number, label: string, onBytes?: (bytes: number) => void) {
  if (!response.body || Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`${label} is larger than expected or has no body.`);
  }
  let bytes = 0;
  const limited = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error(`${label} is larger than expected.`);
      onBytes?.(chunk.byteLength);
      controller.enqueue(chunk);
    },
  }));
  return new Response(limited).blob();
}

/** Only 404 means absent. Access and network failures must surface to the visitor. */
async function readJson(object: ArchiveObject, label: string, signal?: AbortSignal, timeout?: number) {
  const response = await fetchArchive(object, {cache: 'no-cache', signal}, timeout);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}.`);
  const file = await readBlob(response, object.bytes ?? MAX_METADATA_BYTES, label);
  if (object.bytes !== undefined && file.size !== object.bytes) throw new Error(`${label} returned an unexpected size.`);
  await verifyArchiveDigest(object, file);
  return JSON.parse(await file.text()) as unknown;
}

const JSON_FRESH_MS = 5 * 60_000;
const jsonCache = new Map<string, {at: number; value: Promise<unknown>}>();

/** Revalidate shared catalogs after five minutes and drop failures immediately. */
export function archiveJson(object: ArchiveObject, label: string, timeout?: number) {
  const key = object.sha256 ? `${object.url}|${object.sha256}|${object.bytes}` : object.url;
  const kept = jsonCache.get(key);
  if (kept && Date.now() - kept.at < JSON_FRESH_MS) return kept.value;
  const value = readJson(object, label, undefined, timeout).then(data => {
    if (data === undefined) throw new Error(`${label} returned HTTP 404.`);
    return data;
  });
  jsonCache.set(key, {at: Date.now(), value});
  void value.catch(() => {
    if (jsonCache.get(key)?.value === value) jsonCache.delete(key);
  });
  return value;
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === value;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isFeed(feed: unknown): feed is Feed {
  return record(feed) && REALTIME_TABLES.some(table => feed.feed_type === table) &&
    typeof feed.base64url === 'string' && FEED_KEY.test(feed.base64url) &&
    isIsoDate(feed.date_min) && isIsoDate(feed.date_max) && feed.date_min <= feed.date_max;
}

async function inventory(object: ArchiveObject, label: string): Promise<Feed[]> {
  const data = await archiveJson(object, `${label} inventory`, 90_000);
  if (!Array.isArray(data) || data.length > 5000) throw new Error(`${label} has an invalid feed catalog.`);
  return data.filter(isFeed);
}

async function positions(object: ArchiveObject, label: string) {
  return (await inventory(object, label)).filter(feed => feed.feed_type === 'vehicle_positions');
}

function realtimePath(table: string, utcDate: string, feedKey: string) {
  return `${table}/date=${utcDate}/base64url=${feedKey}/data.parquet`;
}

function publicArchive(): ArchiveSource {
  const object = objectResolver(ARCHIVE, 'omit');
  const info = {id: DEFAULT_ARCHIVE_ID, label: 'gtfsrt.io', website: 'https://gtfsrt.io/'};
  return {
    info,
    catalog: () => positions(object('inventory.json'), info.label),
    open: feed => ({
      schedule: object,
      position: async date => object(realtimePath('vehicle_positions', date, feed.base64url)),
    }),
  };
}

function chicagoArchive(): ArchiveSource {
  const object = objectResolver(CHICAGO_POSITIONS, 'omit');
  const schedule = objectResolver(ALMANAC_R2, 'omit');
  const info = {
    id: CHICAGO_ARCHIVE_ID, label: 'Chicago Transit Alerts',
    website: 'https://chicagotransitalerts.app/subscribe/#use-the-data',
    positionTimezone: CHICAGO_TIMEZONE,
  };
  let current: {sha256: string; bytes: number; manifest: Promise<ReturnType<typeof chicagoManifest>>} | undefined;
  async function load() {
    const pointer = chicagoPointer(await archiveJson(object('index.json'), 'Chicago Transit Alerts index'));
    if (current?.sha256 === pointer.sha256 && current.bytes === pointer.bytes) return current.manifest;
    const manifest = archiveJson({...pointer, credentials: 'omit'}, 'Chicago Transit Alerts manifest').then(chicagoManifest);
    current = {sha256: pointer.sha256, bytes: pointer.bytes, manifest};
    void manifest.catch(() => { if (current?.manifest === manifest) current = undefined; });
    return manifest;
  }
  return {
    info,
    catalog: async () => chicagoCatalog(await load()),
    open(feed) {
      const mode = feed.base64url === CHICAGO_FEEDS.bus ? 'bus' : feed.base64url === CHICAGO_FEEDS.train ? 'train' : null;
      if (!mode) throw new Error('Unknown Chicago Transit Alerts feed.');
      let reading: ReturnType<typeof load> | undefined;
      const snapshot = () => reading ??= load().catch(error => { reading = undefined; throw error; });
      return {
        committed: true, schedule, scheduleUrl: CTA_SCHEDULE_URL, timezone: CHICAGO_TIMEZONE,
        localPartitions: true, wholePositions: true,
        tripMatching: mode === 'bus' ? 'cta-bus' : 'unavailable', routeType: mode === 'bus' ? 3 : 1,
        positionQuery: (columns, alias, start, end) => ctaFixesQuery(columns, alias, start, end, mode),
        positionGaps: async () => (await snapshot())[mode].gaps,
        async position(date) {
          const file = (await snapshot())[mode].files.get(date);
          return file ? {...file, credentials: 'omit', firstPartition: date === feed.date_min} : null;
        },
      };
    },
  };
}

function commitReader(object: ResolveObject, date: string, signal?: AbortSignal) {
  const reads = new Map<string, Promise<unknown>>();
  return (agency: string, label: string) => {
    let reading = reads.get(agency);
    if (!reading) {
      reading = readJson(object(`commits/agency=${agency}/date=${date}/manifest.json`), label, signal);
      reads.set(agency, reading);
    }
    return reading;
  };
}

async function committedFile(object: ResolveObject, feed: Feed, date: string, read: ReturnType<typeof commitReader>, table = feed.feed_type) {
  const agency = feed.agency_id;
  if (typeof agency !== 'string' || !SOURCE_ID.test(agency)) throw new Error('Invalid agency ID in the committed archive.');
  if (!isIsoDate(date) || !isFeed(feed)) throw new Error('Invalid date or feed in the committed archive.');
  const partition = realtimePath(table, date, feed.base64url);
  const label = `Archive commit for ${agency} on ${date}`;
  const manifest = await read(agency, label);
  if (manifest === undefined) return null;
  if (!record(manifest) || manifest.schema_version !== 1 || manifest.agency !== agency || manifest.date !== date ||
      typeof manifest.generation !== 'string' || !SHA256.test(manifest.generation) || !Array.isArray(manifest.files)) {
    throw new Error(`${label} is invalid.`);
  }
  const canonical = `compat/v1/${partition}`;
  const files = manifest.files.filter(file => record(file) && file.canonical_key === canonical);
  if (!files.length) return null;
  const [file] = files;
  const path = `generations/${manifest.generation}/${partition}`;
  if (files.length !== 1 || file.table !== table || file.date !== date || file.path !== `compat/v1/${path}` ||
      typeof file.sha256 !== 'string' || !SHA256.test(file.sha256) || typeof file.bytes !== 'number') {
    throw new Error(`${label} has an invalid ${table} object.`);
  }
  const rows = typeof file.rows === 'number' && Number.isSafeInteger(file.rows) && file.rows >= 0 ? file.rows : undefined;
  return {...object(path), bytes: enforceObjectSize(file.bytes, label), sha256: file.sha256, firstPartition: date === feed.date_min,
    ...(rows === undefined ? {} : {rows})};
}

function archiveResolver(baseUrl: string, id: string, credentials: RequestCredentials, mirror = false) {
  if (mirror) return objectResolver(ALMANAC_R2, 'omit');
  return objectResolver(new URL(`archives/${id}/compat/v1/`, baseUrl).href, credentials);
}

export function almanacArchive(baseUrl: string, mirror = false) {
  const object = archiveResolver(baseUrl, ALMANAC_ARCHIVE_ID, 'omit', mirror);
  return {
    catalog: () => inventory(object('inventory.json'), 'Transit Almanac archive'),
    catalogUrl: object('inventory.json').url,
    scheduleCatalogUrl: object('schedules.json').url,
    files: (feeds: Feed[], date: string, signal?: AbortSignal) => {
      const read = commitReader(object, date, signal);
      return Promise.all(feeds.flatMap(feed => {
        const tables = feed.feed_type === 'trip_updates' ? ['trip_updates', 'trip_modifications', 'shapes'] : [feed.feed_type];
        return tables.map(async table => {
          const file = await committedFile(object, feed, date, read, table);
          return file && {...file, table, feedKey: feed.base64url};
        });
      }));
    },
  };
}

function committedArchive(object: ResolveObject, info: ArchiveInfo, schedules: boolean, timezones: ReadonlyMap<string, string>): ArchiveSource {
  return {
    info,
    catalog: () => positions(object('inventory.json'), info.label),
    open(feed, signal) {
      // The time zone probe and the subsequent plan must see the same generation.
      const positions = new Map<string, Promise<ArchiveObject | null>>();
      return {
        committed: true,
        schedule: schedules && feed.schedule_url !== null ? object : null,
        scheduleUrl: typeof feed.schedule_url === 'string' ? feed.schedule_url : undefined,
        timezone: feed.agency_id ? timezones.get(feed.agency_id) : undefined,
        position(date) {
          let position = positions.get(date);
          if (!position) {
            position = committedFile(object, feed, date, commitReader(object, date, signal));
            positions.set(date, position);
            void position.catch(() => positions.delete(date));
          }
          return position;
        },
      };
    },
  };
}

function configuredTimezones(value: unknown) {
  const timezones = new Map<string, string>();
  if (value === undefined) return timezones;
  if (!record(value)) throw new Error('Archive time zones must be an object keyed by agency ID.');
  for (const [agency, zone] of Object.entries(value)) {
    if (!SOURCE_ID.test(agency) || typeof zone !== 'string') throw new Error('Invalid agency time zone in archive-sources.json.');
    new Intl.DateTimeFormat('en', {timeZone: zone});
    timezones.set(agency, zone);
  }
  return timezones;
}

/** The host may add any number of same-origin committed archives without rebuilding the app. */
export async function loadArchives(baseUrl: string) {
  const sources = new Map([publicArchive(), chicagoArchive()].map(source => [source.info.id, source]));
  const config = await readJson({url: new URL('archive-sources.json', baseUrl).href, credentials: 'same-origin'}, 'Archive configuration');
  if (config === undefined) return sources;
  if (!Array.isArray(config)) throw new Error('archive-sources.json must contain an array of archives.');
  for (const entry of config) {
    if (!record(entry) || typeof entry.id !== 'string' || !SOURCE_ID.test(entry.id) || sources.has(entry.id) ||
        typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 80 ||
        (entry.schedules !== undefined && typeof entry.schedules !== 'boolean') ||
        (entry.public !== undefined && typeof entry.public !== 'boolean') ||
        (entry.public === true && entry.signIn === true) ||
        (entry.delivery !== undefined && (entry.delivery !== 'r2' || entry.id !== ALMANAC_ARCHIVE_ID || entry.public !== true)) ||
        (entry.signIn !== undefined && typeof entry.signIn !== 'boolean')) {
      throw new Error('Invalid archive entry in archive-sources.json.');
    }
    const info: ArchiveInfo = {id: entry.id, label: entry.label, delivery: entry.delivery === 'r2' ? 'r2' : undefined};
    if (entry.signIn) info.signInUrl = new URL(`archives/${entry.id}/sign-in`, baseUrl).href;
    const object = archiveResolver(baseUrl, info.id, entry.public === true ? 'omit' : 'same-origin', info.delivery === 'r2');
    sources.set(entry.id, committedArchive(object, info, entry.schedules === true, configuredTimezones(entry.timezones)));
  }
  return sources;
}
