import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {ALMANAC_ARCHIVE_ID, almanacArchive, loadArchives, rangeValidator, scopedFeedKey, verifyArchiveDigest} from '../src/engine/archives.ts';
import {CHICAGO_ARCHIVE_ID, CTA_SCHEDULE_URL, chicagoManifest, chicagoPointer} from '../src/engine/chicago.ts';
import {ALMANAC_R2, ARCHIVE, CHICAGO_POSITIONS, DEFAULT_ARCHIVE_ID} from '../src/engine/contracts.js';

const base = 'https://almanac.example/transit/';
const date = '2026-11-15';
const feed = {base64url: 'YWdlbmN5', agency_id: 'metro', feed_type: 'vehicle_positions', date_min: date, date_max: date};
const committed = {id: 'b2', label: 'GTFS-RT Archive', timezones: {metro: 'America/Chicago'}};
const root = `${base}archives/b2/compat/v1/`;
const commitUrl = `${root}commits/agency=metro/date=${date}/manifest.json`;
const partition = `vehicle_positions/date=${date}/base64url=${feed.base64url}/data.parquet`;
const generation = 'a'.repeat(64);
const key = `generations/${generation}/${partition}`;
const file = {table: 'vehicle_positions', date, canonical_key: `compat/v1/${partition}`, path: `compat/v1/${key}`, sha256: 'b'.repeat(64), bytes: 100};
const manifest = {schema_version: 1, agency: 'metro', date, generation, files: [file]};

test('registry resolves public and multiple committed archives with stable cache scopes', async t => {
  let commitReads = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    if (url === `${base}archive-sources.json`) return Response.json([committed, {id: 'third', label: 'Third', schedules: true, signIn: true}]);
    if (url === `${root}inventory.json`) return Response.json([feed, {...feed, feed_type: 'trip_updates'}]);
    assert.equal(url, commitUrl);
    commitReads += 1;
    return Response.json(manifest);
  });

  const sources = await loadArchives(base);
  assert.deepEqual([...sources.keys()], [DEFAULT_ARCHIVE_ID, CHICAGO_ARCHIVE_ID, 'b2', 'third']);
  const signal = new AbortController().signal;
  const publicReader = sources.get(DEFAULT_ARCHIVE_ID).open(feed, signal);
  assert.deepEqual(await publicReader.position(date), {url: ARCHIVE + partition, credentials: 'omit'});
  const source = sources.get('b2');
  assert.equal(source.info.signInUrl, undefined);
  assert.deepEqual(await source.catalog(), [feed]);
  const reader = source.open(feed, signal);
  assert.equal(reader.timezone, 'America/Chicago');
  assert.equal(reader.schedule, null);
  const position = await reader.position(date);
  assert.deepEqual(position, {url: root + key, credentials: 'same-origin', bytes: 100, sha256: file.sha256, firstPartition: true});
  assert.equal(await reader.position(date), position);
  assert.equal(commitReads, 1);
  const third = sources.get('third');
  assert.equal(third.info.signInUrl, `${base}archives/third/sign-in`);
  const scheduled = third.open(feed, signal);
  assert.equal(scheduled.schedule('schedules.json').url, `${base}archives/third/compat/v1/schedules.json`);

  const cacheKeys = [...sources.keys()].map(sourceId => scopedFeedKey({sourceId, feedKey: feed.base64url}));
  assert.equal(cacheKeys[0], feed.base64url);
  assert.equal(new Set(cacheKeys).size, 4);
  assert.throws(() => scopedFeedKey({sourceId: 'b2', feedKey: '../../feed'}), /Invalid archive or feed ID/);
});

test('commits distinguish absent positions from denied requests and reject an untrusted object path', async t => {
  let respond = () => new Response(null, {status: 403});
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === `${base}archive-sources.json`) return Response.json([committed]);
    assert.equal(url, commitUrl);
    return respond();
  });
  const source = (await loadArchives(base)).get('b2');
  const reader = source.open(feed, new AbortController().signal);
  await assert.rejects(reader.position(date), /HTTP 403/);
  respond = () => Response.json({...manifest, files: [{...file, path: 'https://untrusted.example/data.parquet'}]});
  await assert.rejects(reader.position(date), /invalid vehicle_positions object/);
  respond = () => new Response(null, {status: 404});
  assert.equal(await reader.position(date), null);
  respond = () => Response.json({...manifest, files: []});
  assert.equal(await source.open(feed, new AbortController().signal).position(date), null);
});

test('an absent configuration still opens the public archive', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {status: 404}));
  assert.deepEqual([...(await loadArchives(base)).keys()], [DEFAULT_ARCHIVE_ID, CHICAGO_ARCHIVE_ID]);
});

test('public downloads use one commit per day and omit browser credentials', async t => {
  const home = 'https://public-archive.example/';
  const archive = almanacArchive(home);
  const trips = {...feed, feed_type: 'trip_updates', base64url: 'dHJpcHM'};
  const scheduledFeed = {...feed, schedule_url: 'https://agency.example/schedule.zip'};
  const tripPartition = `trip_updates/date=${date}/base64url=${trips.base64url}/data.parquet`;
  const tripKey = `generations/${generation}/${tripPartition}`;
  const additional = ['trip_modifications', 'shapes'].map(table => {
    const partition = `${table}/date=${date}/base64url=${trips.base64url}/data.parquet`;
    return {...file, table, path: `compat/v1/generations/${generation}/${partition}`, canonical_key: `compat/v1/${partition}`};
  });
  let commitReads = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('archive-sources.json')) {
      return Response.json([{id: ALMANAC_ARCHIVE_ID, label: 'Almanac', schedules: true, public: true}]);
    }
    assert.equal(init.credentials, 'omit');
    if (url === archive.catalogUrl) return Response.json([scheduledFeed, trips]);
    assert.match(url, /\/commits\/agency=metro\//);
    commitReads += 1;
    return Response.json({...manifest, files: [
      file,
      {...file, table: 'trip_updates', path: `compat/v1/${tripKey}`, canonical_key: `compat/v1/${tripPartition}`, rows: 12},
      ...additional,
    ]});
  });
  assert.deepEqual(await archive.catalog(), [scheduledFeed, trips]);
  const files = await archive.files([scheduledFeed, trips], date);
  assert.equal(commitReads, 1);
  assert.equal(files[1].rows, 12);
  assert.deepEqual(files.slice(2).map(f => [f.table, f.feedKey]), additional.map(f => [f.table, trips.base64url]));
  assert.equal(files[1].url, home + `archives/${ALMANAC_ARCHIVE_ID}/compat/v1/` + tripKey);
  const sources = await loadArchives(home);
  const source = sources.get(ALMANAC_ARCHIVE_ID);
  assert.deepEqual(await source.catalog(), [scheduledFeed]);
  const signal = new AbortController().signal;
  assert.equal(source.open(scheduledFeed, signal).scheduleUrl, scheduledFeed.schedule_url);
  assert.equal(source.open({...scheduledFeed, schedule_url: null}, signal).schedule, null);
});

test('the public Almanac mirror serves both archive views with anonymous requests', async t => {
  const mirror = 'https://data.transitalmanac.app/compat/v1/';
  const entry = {id: ALMANAC_ARCHIVE_ID, label: 'Almanac', schedules: true, public: true, delivery: 'r2'};
  const scheduledFeed = {...feed, schedule_url: 'https://agency.example/schedule.zip'};
  let config = [entry];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === base + 'archive-sources.json') return Response.json(config);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    if (url === mirror + 'inventory.json') return Response.json([scheduledFeed]);
    assert.equal(url, mirror + 'commits/agency=metro/date=' + date + '/manifest.json');
    return Response.json(manifest);
  });

  const sources = await loadArchives(base);
  assert.deepEqual([...sources.keys()], [DEFAULT_ARCHIVE_ID, CHICAGO_ARCHIVE_ID, ALMANAC_ARCHIVE_ID]);
  const source = sources.get(ALMANAC_ARCHIVE_ID);
  assert.deepEqual(await source.catalog(), [scheduledFeed]);
  const reader = source.open(scheduledFeed, new AbortController().signal);
  assert.equal(reader.schedule('schedules.json').url, mirror + 'schedules.json');
  assert.deepEqual(await reader.position(date), {url: mirror + key, credentials: 'omit', bytes: 100, sha256: file.sha256, firstPartition: true});

  const archive = almanacArchive(base, true);
  assert.deepEqual(await archive.catalog(), [scheduledFeed]);
  assert.equal(archive.scheduleCatalogUrl, mirror + 'schedules.json');
  assert.equal((await archive.files([scheduledFeed], date))[0].url, mirror + key);
  for (const invalid of [{...entry, id: 'other'}, {...entry, public: false}, {...entry, delivery: 'https://other.example/'}]) {
    config = [invalid];
    await assert.rejects(loadArchives(base), /Invalid archive entry/);
  }
});

test('committed reads require the expected range and check the assembled bytes', async () => {
  const object = {url: 'https://data.transitalmanac.app/compat/v1/table.parquet',
    credentials: 'omit', sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'};
  const response = (range, etag) => new Response(null, {status: 206, headers: {'Content-Range': range, ETag: etag}});
  const validate = rangeValidator(object, 3);
  validate(response('bytes 0-0/3', '"one"'), 0, 0);
  assert.throws(() => validate(response('bytes 1-2/3', '"two"'), 1, 2), /inconsistent/);
  assert.throws(() => validate(response('bytes 0-1/3', '"one"'), 1, 2), /invalid/);
  validate(response('bytes 1-2/3', '"one"'), 1, 2);
  await verifyArchiveDigest(object, new Blob(['abc']));
  await assert.rejects(verifyArchiveDigest(object, new Blob(['xyz'])), /SHA-256/);
});

test('Chicago uses immutable local position files and gets CTA timetables from the Almanac archive', async t => {
  const partitionFor = mode => ({
    path: `positions/${mode}/2026/11/${date}.${generation}.parquet`,
    schema_version: 2, format: 'parquet', sha256: generation, bytes: 11, rows: 7,
  });
  const buses = partitionFor('bus');
  const snapshot = {
    manifest_version: 2, schema_version: 2, format: 'parquet', timezone: 'America/Chicago',
    days: [{date, files: {bus: buses, train: partitionFor('train')}}],
    known_gaps: [{start: `${date}T14:00-06:00`, end: `${date}T14:15-06:00`, feeds: ['train'], note: 'No polls recorded'}],
  };
  const encoded = Buffer.from(JSON.stringify(snapshot));
  const sha256 = createHash('sha256').update(encoded).digest('hex');
  const path = `positions/manifests/${sha256}.json`;
  const pointer = {manifest_version: 2, path, sha256, bytes: encoded.length};
  let manifestReads = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === base + 'archive-sources.json') return new Response(null, {status: 404});
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    if (url === CHICAGO_POSITIONS + 'index.json') return Response.json(pointer);
    assert.equal(url, CHICAGO_POSITIONS + path.slice('positions/'.length));
    manifestReads += 1;
    return new Response(manifestReads === 1 ? Buffer.alloc(encoded.length, '0') : encoded);
  });

  const source = (await loadArchives(base)).get(CHICAGO_ARCHIVE_ID);
  await assert.rejects(source.catalog(), /SHA-256/);
  const [bus, rail] = await source.catalog();
  assert.deepEqual([bus.base64url, rail.base64url], ['cta-bus', 'cta-rail']);
  assert.equal(bus.total_records, 7);
  assert.equal(rail.date_min, date);
  const signal = new AbortController().signal;
  const busArchive = source.open(bus, signal);
  const railArchive = source.open(rail, signal);
  assert.equal(busArchive.timezone, 'America/Chicago');
  assert.equal(busArchive.localPartitions, true);
  assert.equal(busArchive.wholePositions, true);
  assert.equal(busArchive.scheduleUrl, CTA_SCHEDULE_URL);
  assert.equal(busArchive.schedule('schedules.json').url, `${ALMANAC_R2}schedules.json`);
  assert.equal(busArchive.tripMatching, 'cta-bus');
  assert.equal(railArchive.tripMatching, 'unavailable');
  assert.deepEqual(await busArchive.position(date), {
    url: CHICAGO_POSITIONS + buses.path.slice('positions/'.length), credentials: 'omit', sha256: generation,
    bytes: 11, rows: 7, firstPartition: true,
  });
  assert.equal(await busArchive.position('2026-11-14'), null);
  assert.deepEqual(await busArchive.positionGaps(), []);
  assert.equal((await railArchive.positionGaps())[0].note, 'No polls recorded');
  assert.equal(manifestReads, 2);
  assert.throws(() => chicagoPointer({...pointer, path: 'https://untrusted.example/manifest.json'}), /invalid positions manifest/);
  assert.throws(() => chicagoManifest({...snapshot, days: [{date, files: {bus: {...buses, path: '../bus.parquet'}}}]}), /invalid positions manifest/);
});
