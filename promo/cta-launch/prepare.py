"""Prepare captured footage for the composition.

- Converts PNG stills to JPEG so every frame decodes quickly.
- Projects the exported speed-map GeoJSON into a compact network file, with
  each segment's speed class for every hour and its distance from the Loop.
- Finds the time control's cursor dot in each hour frame so the composited
  pointer can follow the real slider.
"""
import json
import math
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent
FOOT = ROOT / 'footage'

# Bus breaks from DESIGN.md: 5, 8, 10, 13, 16, 20 mph. Rail: 10, 15, 20, 28, 36, 45.
BREAKS = {'bus': [5, 8, 10, 13, 16, 20], 'rail': [10, 15, 20, 28, 36, 45]}
LOOP = (-87.6278, 41.8819)  # State & Madison
LAT0 = math.radians(41.85)


def speed_class(mph, breaks):
    if mph is None:
        return -1
    for i, b in enumerate(breaks):
        if mph < b:
            return i
    return len(breaks)


def network(kind):
    data = json.loads((FOOT / 'geo' / f'cta-{kind}.geojson').read_text())
    breaks = BREAKS[kind]
    out = []
    for f in data['features']:
        p = f['properties']
        coords = f['geometry']['coordinates']
        # Equirectangular around Chicago, in kilometres east and north of the Loop.
        pts = []
        for lon, lat in coords:
            x = (lon - LOOP[0]) * 111.32 * math.cos(LAT0)
            y = (lat - LOOP[1]) * 110.57
            pts += [round(x, 3), round(y, 3)]
        mid = coords[len(coords) // 2]
        d = math.hypot((mid[0] - LOOP[0]) * 111.32 * math.cos(LAT0), (mid[1] - LOOP[1]) * 110.57)
        hours = ''.join(
            str(speed_class(p.get(f'h{h:02d}_mph'), breaks) + 1) for h in range(4, 28)
        )  # '0' = no data, '1'..'7' = classes c0..c6
        allday = speed_class(p.get('all_day_mph'), breaks) + 1
        out.append({'p': pts, 'd': round(d, 2), 'h': hours, 'a': allday})
    out.sort(key=lambda s: s['d'])
    return out


def stills():
    for png in FOOT.rglob('*.png'):
        jpg = png.with_suffix('.jpg')
        if jpg.exists() and jpg.stat().st_mtime > png.stat().st_mtime:
            continue
        im = Image.open(png).convert('RGB')
        im.save(jpg, quality=92, subsampling=0)
        print('jpeg', jpg.relative_to(ROOT), im.size)


def cursor_dots(folder):
    """The time control's cursor dot is the most saturated orange mark below the map."""
    dots = {}
    for jpg in sorted((FOOT / folder).glob('h*.jpg')):
        im = Image.open(jpg).convert('RGB')
        w, h = im.size
        s = w / 1600
        # Search the plot band of the time control (CSS y 700..880) for orange pixels.
        box = (int(220 * s), int(700 * s), int(1290 * s), int(880 * s))
        crop = im.crop(box)
        px = crop.load()
        rows = []
        for y in range(crop.size[1]):
            hits = [x for x in range(crop.size[0]) if (lambda c: c[0] > 190 and 80 < c[1] < 150 and c[2] < 90)(px[x, y])]
            rows.append(hits)
        widest = max(len(r) for r in rows)
        if widest < 6:
            continue
        # The dot is several times wider than the one-pixel cursor line.
        dot = [(y, r) for y, r in enumerate(rows) if len(r) >= widest * 0.6]
        cy = sum(y for y, _ in dot) / len(dot)
        cx = sum(sum(r) / len(r) for _, r in dot) / len(dot)
        dots[jpg.stem] = [round((box[0] + cx) / s, 1), round((box[1] + cy) / s, 1)]
    return dots


if __name__ == '__main__':
    stills()
    net = {'bus': network('bus'), 'rail': network('rail')}
    (FOOT / 'network.json').write_text(json.dumps(net, separators=(',', ':')))
    print('network', {k: len(v) for k, v in net.items()}, (FOOT / 'network.json').stat().st_size)
    meta = {'dots': {k: cursor_dots(k) for k in ['mapdark']}}
    meta['analyze'] = json.loads((FOOT / 'analyze' / 'times.json').read_text())
    (FOOT / 'meta.json').write_text(json.dumps(meta, indent=1))
    print(json.dumps(meta['dots'])[:600])
