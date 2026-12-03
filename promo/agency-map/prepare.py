"""Gather every agency Transit Almanac lists, and where each one runs.

For each vehicle-position feed in the three archives the app reads, find the
agency's newest archived GTFS schedule and read its stop locations. Two
agencies have no archived schedule, so their stops come from the agency's own
GTFS zip; Detroit's published zip refuses automated downloads, so its footprint
is one day of its own archived vehicle positions instead.

Writes data/agencies.json. Needs pyarrow and numpy.
"""
import csv
import datetime
import io
import json
import math
import urllib.request
import zipfile
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

HERE = Path(__file__).resolve().parent
RAW = HERE / 'data' / 'raw'
GTFSRT = 'https://storage.googleapis.com/parquet.gtfsrt.io/'
ALMANAC = 'https://data.transitalmanac.app/compat/v1/'
CTA_SCHEDULE = 'https://www.transitchicago.com/downloads/sch_data/google_transit.zip'
FALLBACK_ZIPS = {
    'akron-metro': 'https://realtimemetro.availtec.com/infopoint/gtfs-zip.ashx',
    'rta': 'https://web.riversidetransit.com/google_transit.zip',
}
GPS_FOOTPRINT = {'ddot-detroit'}
FEED_HEALTH = HERE.parent.parent / 'public' / 'feed-health.json'


def fetch(url, name):
    path = RAW / name
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(url, headers={'User-Agent': 'transit-almanac-agency-map'})
        with urllib.request.urlopen(req, timeout=180) as r:
            path.write_bytes(r.read())
    return path


def fetch_json(url, name):
    return json.loads(fetch(url, name).read_text())


def keep(lat, lon, kind):
    if kind not in (None, '', 0, '0'):
        return False
    return 15 < lat < 50 and -125 < lon < -65


def parquet_stops(path):
    t = pq.read_table(path).to_pydict()
    kinds = t.get('location_type') or [None] * len(t['stop_lat'])
    out = set()
    for lat, lon, kind in zip(t['stop_lat'], t['stop_lon'], kinds):
        try:
            lat, lon = float(lat), float(lon)
        except (TypeError, ValueError):
            continue
        if keep(lat, lon, kind):
            out.add((round(lon, 4), round(lat, 4)))
    return out


def zip_stops(path):
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.lower().endswith('stops.txt'))
        text = z.read(name).decode('utf-8-sig')
    out = set()
    for row in csv.DictReader(io.StringIO(text)):
        try:
            lat, lon = float(row['stop_lat']), float(row['stop_lon'])
        except (KeyError, ValueError):
            continue
        if keep(lat, lon, row.get('location_type')):
            out.add((round(lon, 4), round(lat, 4)))
    return out


def gps_points(path):
    """Places vehicles report again and again: the streets the agency runs on."""
    t = pq.read_table(path, columns=['latitude', 'longitude']).to_pydict()
    lat = np.array([v or np.nan for v in t['latitude']], dtype=float)
    lon = np.array([v or np.nan for v in t['longitude']], dtype=float)
    ok = np.isfinite(lat) & np.isfinite(lon) & (lat > 15) & (lat < 50) & (lon > -125) & (lon < -65)
    cells, counts = np.unique(np.round(np.stack([lon[ok], lat[ok]], 1), 3), axis=0, return_counts=True)
    return {(float(x), float(y)) for (x, y), n in zip(cells, counts) if n >= 6}


def newest(catalog, schedule_url):
    entry = next((c for c in catalog if c['schedule_url'] == schedule_url), None)
    if not entry or not entry.get('versions'):
        return None
    version = max(entry['versions'], key=lambda v: v['date_retrieved'])
    return entry['base64url'], version['_feed_digest'], version['date_retrieved']


def anchor(points):
    """The middle of the agency's densest 4 km cell: downtown, nearly always."""
    p = np.array(points)
    kx = 111.32 * math.cos(math.radians(np.median(p[:, 1])))
    gx, gy = np.floor(p[:, 0] * kx / 4), np.floor(p[:, 1] * 111.32 / 4)
    cells, counts = np.unique(np.stack([gx, gy], 1), axis=0, return_counts=True)
    cx, cy = cells[counts.argmax()]
    inside = (gx == cx) & (gy == cy)
    return [round(float(p[inside, 0].mean()), 4), round(float(p[inside, 1].mean()), 4)]


def trim(points, at):
    """Drop strays far beyond the agency's own spread (a few RTD stops sit 300 km out)."""
    p = np.array(points)
    kx = 111.32 * math.cos(math.radians(at[1]))
    d = np.hypot((p[:, 0] - at[0]) * kx, (p[:, 1] - at[1]) * 111.32)
    limit = max(150, 3 * np.percentile(d, 95))
    return [tuple(x) for x in p[d <= limit].tolist()], int((d > limit).sum())


def main():
    health = json.loads(FEED_HEALTH.read_text())['feeds']
    sources = {
        'gtfsrt.io': (GTFSRT, fetch_json(GTFSRT + 'inventory.json', 'gtfsrtio-inventory.json'),
                      fetch_json(GTFSRT + 'schedules.json', 'gtfsrtio-schedules.json')),
        'Transit Almanac archive': (ALMANAC, fetch_json(ALMANAC + 'inventory.json', 'almanac-inventory.json'),
                                    fetch_json(ALMANAC + 'schedules.json', 'almanac-schedules.json')),
    }
    feed_rows = {r['base64url']: r for r in pq.read_table(fetch(GTFSRT + 'feeds.parquet', 'gtfsrtio-feeds.parquet')).to_pylist()}

    agencies = {}
    for archive, (root, inventory, _) in sources.items():
        for feed in inventory:
            if feed['feed_type'] != 'vehicle_positions':
                continue
            if archive == 'gtfsrt.io':
                row = feed_rows.get(feed['base64url'], {})
                urls = json.loads(row.get('schedule_urls') or '[]') or [row.get('schedule_url')]
            else:
                urls = [feed.get('schedule_url')]
            a = agencies.setdefault(feed['agency_id'], {
                'id': feed['agency_id'], 'name': feed['agency_name'], 'archive': archive,
                'feeds': [], 'schedule_urls': [], 'vp': feed,
            })
            h = health.get(feed['base64url'], {})
            a['feeds'].append({'system': feed.get('system_name'), 'status': h.get('status'), 'reason': h.get('reason'),
                               'date_min': feed['date_min'], 'date_max': feed['date_max']})
            a['schedule_urls'] += [u for u in urls if u and u not in a['schedule_urls']]
    agencies['cta'] = {'id': 'cta', 'name': 'Chicago Transit Authority', 'archive': 'Chicago Transit Alerts',
                       'feeds': [{'system': 'Bus', 'status': 'ok'}, {'system': 'Rail', 'status': 'ok'}],
                       'schedule_urls': [CTA_SCHEDULE]}

    for a in agencies.values():
        points, source, schedule_dates = set(), 'stops', []
        archive = a['archive'] if a['archive'] in sources else 'Transit Almanac archive'
        root, _, schedules = sources[archive]
        for i, url in enumerate(a['schedule_urls']):
            hit = newest(schedules, url)
            if hit:
                base, digest, retrieved = hit
                path = fetch(f'{root}schedules/base64url={base}/_feed_digest={digest}/stops.parquet', f"stops-{a['id']}-{i}.parquet")
                points |= parquet_stops(path)
                schedule_dates.append(retrieved)
        if not points and a['id'] in FALLBACK_ZIPS:
            points = zip_stops(fetch(FALLBACK_ZIPS[a['id']], f"gtfs-{a['id']}.zip"))
            source = 'agency GTFS'
        if not points and a['id'] in GPS_FOOTPRINT:
            vp = a['vp']
            url = f"{GTFSRT}vehicle_positions/date={vp['date_max']}/base64url={vp['base64url']}/data.parquet"
            points = gps_points(fetch(url, f"positions-{a['id']}-{vp['date_max']}.parquet"))
            source = f"vehicle positions, {vp['date_max']}"
        if not points:
            raise SystemExit(f"no footprint for {a['name']}")
        points = sorted(points)
        at = anchor(points)
        kept, dropped = trim(points, at)
        a.update(points=kept, anchor=at, footprint=source, schedule_retrieved=max(schedule_dates) if schedule_dates else None)
        a.pop('vp', None)
        print(f"{a['archive']:<24} {a['name']:<48} {len(kept):>6} points ({source}){f', {dropped} strays dropped' if dropped else ''}")

    (HERE / 'data' / 'meta.json').write_text(json.dumps({'generated': datetime.date.today().isoformat()}))
    out = HERE / 'data' / 'agencies.json'
    out.write_text(json.dumps(sorted(agencies.values(), key=lambda a: a['name'].lower()), separators=(',', ':')))
    print('wrote', out, f'{out.stat().st_size / 1e6:.1f} MB', len(agencies), 'agencies',
          sum(len(a['feeds']) for a in agencies.values()), 'vehicle feeds')


if __name__ == '__main__':
    main()
