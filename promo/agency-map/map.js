// Every agency Transit Almanac reads, on one plate.
//
// The ground (land, state lines, each agency's stops) is painted on a canvas;
// markers, leaders and labels go in an SVG above it. Places too close to label
// at national scale get their own magnified inset, markers that still collide
// are nudged apart (with a tether back to the true spot), and every label is
// placed by searching positions around its marker for the cheapest one that
// overlaps nothing, drawing a leader line when it has to move away.
import {geoAlbers, geoConicEqualArea, geoContains, geoPath} from 'd3-geo';
import {feature, mesh} from 'topojson-client';

const W = 2560, H = 1440;
const DPR = window.devicePixelRatio || 1;
const PAPER = '#fbfaf7', LAND = '#e8e6de';

// The app's first, second and fourth series colours: blue, orange, green.
// Blue and purple collapse for deuteranopes, so purple is not used.
const ARCHIVES = [
  {id: 'Transit Almanac archive', color: '#1e6fa8'},
  {id: 'gtfsrt.io', color: '#c8541a'},
  {id: 'Chicago Transit Alerts', color: '#23845a'},
];
const COLOR = Object.fromEntries(ARCHIVES.map(a => [a.id, a.color]));

// Name as riders know it, then the place when the name doesn't already say it.
const LABELS = {
  'cta': ['CTA', 'Chicago · bus and rail'],
  'actransit': ['AC Transit', 'Oakland, East Bay'],
  'bcrta': ['Butler County RTA', 'Ohio'],
  'cats': ['CATS', 'Charlotte'],
  'citybus-lafayette': ['CityBus', 'Lafayette, Indiana'],
  'gcrta': ['Greater Cleveland RTA'],
  'dayton-rta': ['Greater Dayton RTA'],
  'king-county-metro': ['King County Metro', 'Seattle'],
  'metro-transit-madison': ['Metro Transit', 'Madison'],
  'metro-transit-mpls': ['Metro Transit', 'Minneapolis–St. Paul'],
  'mta': ['MTA', 'New York City buses'],
  'nyc-ferry': ['NYC Ferry'],
  'vta': ['VTA', 'San José'],
  'septa': ['SEPTA', 'Philadelphia · bus and regional rail'],
  'wrta-youngstown': ['WRTA', 'Youngstown'],
  'bigbluebus': ['Big Blue Bus', 'Santa Monica'],
  'ddot-detroit': ['DDOT', 'Detroit'],
  'metrolink': ['Metrolink', 'Southern California rail'],
  'mountain-line-missoula': ['Mountain Line', 'Missoula'],
  'sound-transit': ['Sound Transit', 'Seattle region'],
  'broward-county-transit': ['Broward County Transit', 'archive ends July 21'],
  'akron-metro': ['Akron METRO'],
  'camtran': ['CamTran', 'Johnstown'],
  'cata-sc': ['CATA', 'State College'],
  'bustang': ['Bustang', 'Colorado intercity'],
  'cttransit': ['CTtransit', 'Connecticut'],
  'rtd': ['RTD', 'Denver'],
  'gtrans': ['GTrans', 'Gardena'],
  'gopasco': ['GoPasco', 'Pasco County, Florida'],
  'indygo': ['IndyGo', 'Indianapolis'],
  'kmetro': ['KMetro', 'Kalamazoo'],
  'lextran': ['Lextran', 'Lexington'],
  'mbta': ['MBTA', 'Boston'],
  'prt': ['PRT', 'Pittsburgh · bus and rail'],
  'ripta': ['RIPTA', 'Rhode Island'],
  'rta': ['RTA', 'Riverside County'],
  'sacrt': ['SacRT', 'Sacramento'],
  'sbmtd': ['MTD', 'Santa Barbara'],
  'santa-cruz': ['Santa Cruz METRO'],
  'sportran': ['SporTran', 'Shreveport'],
  'the-wave': ['The Wave', 'Mobile'],
  'wcta-gb': ['WCTA', 'Greensburg'],
  'wta': ['WTA', 'Bellingham'],
};

// Where the densest stops miss the agency's centre of gravity.
const ANCHORS = {
  'metrolink': [-118.2365, 34.0562],   // Union Station
  'nyc-ferry': [-74.0065, 40.7033],    // Pier 11 / Wall St
  'cttransit': [-72.6812, 41.7658],    // Hartford
  'santa-cruz': [-122.0262, 36.9719],  // downtown Santa Cruz
};

const INSETS = [
  {
    id: 'lakes', title: 'Great Lakes and Ohio Valley',
    bounds: [[-88.05, 37.9], [-77.75, 42.45]], frame: [1920, 326, 576, 430], scale: 50,
    members: ['cta', 'citybus-lafayette', 'indygo', 'kmetro', 'ddot-detroit', 'lextran', 'bcrta', 'dayton-rta',
      'gcrta', 'akron-metro', 'wrta-youngstown', 'prt', 'wcta-gb', 'camtran', 'cata-sc'],
  },
  {
    id: 'northeast', title: 'Northeast',
    bounds: [[-75.75, 39.75], [-70.6, 42.75]], frame: [1920, 814, 576, 436], scale: 25,
    members: ['septa', 'mta', 'nyc-ferry', 'cttransit', 'ripta', 'mbta'],
  },
  {
    id: 'norcal', title: 'Northern California',
    bounds: [[-122.7, 36.8], [-120.95, 38.8]], frame: [64, 326, 400, 284], scale: 25,
    members: ['sacrt', 'actransit', 'vta', 'santa-cruz'],
  },
  {
    id: 'socal', title: 'Southern California',
    bounds: [[-120.0, 33.2], [-116.75, 34.8]], frame: [64, 668, 400, 300], scale: 25,
    members: ['sbmtd', 'metrolink', 'bigbluebus', 'gtrans', 'rta'],
  },
];
const MAIN = {fit: [[500, 300], [1880, 1250]], bounds: [480, 290, 1900, 1262]};

// Quiet place names for the insets: lakes and ocean, and the states in view.
const WATER = [
  ['Lake Michigan', -87.25, 42.25], ['Lake Erie', -81.6, 41.95], ['Lake St. Clair', -82.7, 42.45],
  ['Atlantic Ocean', -72.6, 40.35], ['Long Island Sound', -72.9, 41.08],
  ['Pacific Ocean', -118.95, 33.62], ['Pacific Ocean', -122.4, 36.86], ['Santa Monica Bay', -118.62, 33.86],
];
const STATE_ABBR = {Illinois: 'Illinois', Indiana: 'Indiana', Ohio: 'Ohio', Pennsylvania: 'Pennsylvania', Michigan: 'Michigan',
  Kentucky: 'Kentucky', 'West Virginia': 'W. Virginia', 'New York': 'New York', 'New Jersey': 'New Jersey', Connecticut: 'Conn.',
  Massachusetts: 'Massachusetts', 'Rhode Island': 'R.I.', California: 'California', Nevada: 'Nevada', Arizona: 'Arizona',
  Delaware: 'Del.', Maryland: 'Maryland', Vermont: 'Vt.', 'New Hampshire': 'N.H.'};
const STATE_AT = {Michigan: [-85.3, 42.6], Ohio: [-82.75, 40.3], Indiana: [-86.3, 40.75], Illinois: [-87.85, 39.3],
  Pennsylvania: [-77.9, 41.65], Kentucky: [-85.2, 38.2], 'West Virginia': [-80.55, 39.0], 'New York': [-74.6, 42.35],
  'New Jersey': [-74.55, 40.25], Connecticut: [-72.75, 41.62], Massachusetts: [-72.2, 42.45], 'Rhode Island': [-71.5, 41.65],
  Nevada: [-117.0, 37.9], Delaware: [-75.5, 39.85], Maryland: [-75.6, 39.55],
  Vermont: [-72.7, 42.85], 'New Hampshire': [-71.7, 42.85]};

const ctx = document.getElementById('ground').getContext('2d');
const svg = document.getElementById('ink');
const measureCtx = document.createElement('canvas').getContext('2d');

function el(name, attrs = {}, parent = svg) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  parent.appendChild(node);
  return node;
}

// ---------- geometry helpers ----------

const overlap = (a, b, m = 0) => a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;
function circleRect(cx, cy, r, b) {
  const dx = cx - Math.max(b.x, Math.min(cx, b.x + b.w)), dy = cy - Math.max(b.y, Math.min(cy, b.y + b.h));
  return dx * dx + dy * dy < r * r;
}
function rectDistance(x, y, b) {
  return Math.hypot(x - Math.max(b.x, Math.min(x, b.x + b.w)), y - Math.max(b.y, Math.min(y, b.y + b.h)));
}
function segSeg(p1, p2, p3, p4) {
  const d = (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]);
  if (!d) return false;
  const u = ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d;
  const v = ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
  return u > 0 && u < 1 && v > 0 && v < 1;
}
function segRect(p, q, b) {
  const inside = pt => pt[0] > b.x && pt[0] < b.x + b.w && pt[1] > b.y && pt[1] < b.y + b.h;
  if (inside(p) || inside(q)) return true;
  const c = [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
  return c.some((a, i) => segSeg(p, q, a, c[(i + 1) % 4]));
}
function segCircle(p, q, cx, cy, r) {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const t = Math.max(0, Math.min(1, ((cx - p[0]) * dx + (cy - p[1]) * dy) / (dx * dx + dy * dy || 1)));
  const x = p[0] + t * dx - cx, y = p[1] + t * dy - cy;
  return x * x + y * y < r * r;
}

// ---------- markers: nudge apart what still collides ----------

function dodge(markers, gap = 2.5) {
  for (let it = 0; it < 400; it++) {
    let moved = false;
    for (let i = 0; i < markers.length; i++) {
      for (let j = i + 1; j < markers.length; j++) {
        const a = markers[i], b = markers[j];
        let dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
        const min = a.r + b.r + gap;
        if (d >= min) continue;
        if (d < 0.01) { const t = (i * 2.4 + j) % (2 * Math.PI); dx = Math.cos(t); dy = Math.sin(t); d = 1; }
        const push = (min - d) / 2 + 0.01;
        a.x -= dx / d * push; a.y -= dy / d * push;
        b.x += dx / d * push; b.y += dy / d * push;
        moved = true;
      }
    }
    if (it < 300) for (const m of markers) { m.x += (m.x0 - m.x) * 0.02; m.y += (m.y0 - m.y) * 0.02; }
    else if (!moved) break;
  }
}

// ---------- labels: cheapest spot that overlaps nothing ----------

const ANGLES = [[0, 0], [180, 0.6], [-30, 1], [30, 1], [-150, 1.6], [150, 1.6], [-90, 2.2], [90, 2.4], [-60, 2.6], [60, 2.6], [-120, 3], [120, 3]];
const RINGS = [[5, 0], [18, 6], [34, 11], [54, 18], [78, 28], [106, 42], [140, 60]];

function measure(lines) {
  measureCtx.font = '650 15px Inter';
  let w = measureCtx.measureText(lines[0]).width;
  if (lines[1]) { measureCtx.font = '400 13px Inter'; w = Math.max(w, measureCtx.measureText(lines[1]).width); }
  return {w: Math.ceil(w) + 2, h: lines[1] ? 35 : 19};
}

function candidate(item, deg, dist) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const ax = item.m.x + c * (item.m.r + dist), ay = item.m.y + s * (item.m.r + dist);
  const {w, h} = item;
  const x = c > 0.35 ? ax : c < -0.35 ? ax - w : ax - w / 2;
  const y = s > 0.35 ? ay : s < -0.35 ? ay - h : ay - h / 2;
  const anchor = c > 0.35 ? 'start' : c < -0.35 ? 'end' : 'middle';
  const box = {x, y, w, h, anchor, dist};
  box.leader = dist > 8 ? leaderFor(item.m, box) : null;
  return box;
}

function leaderFor(m, b) {
  const px = Math.max(b.x, Math.min(m.x, b.x + b.w)), py = Math.max(b.y, Math.min(m.y, b.y + b.h));
  const dx = px - m.x, dy = py - m.y, d = Math.hypot(dx, dy) || 1;
  return [[m.x + dx / d * (m.r + 2.5), m.y + dy / d * (m.r + 2.5)], [px - dx / d * 3, py - dy / d * 3]];
}

// Where stops are painted, so labels prefer bare land and leave footprints visible.
function densityGrid(agencies, project, frame, cell = 6) {
  const grid = new Map();
  for (const a of agencies) for (const p of a.points) {
    const xy = project(p);
    if (!xy || (frame && (xy[0] < frame[0] || xy[1] < frame[1] || xy[0] > frame[0] + frame[2] || xy[1] > frame[1] + frame[3]))) continue;
    const k = `${Math.floor(xy[0] / cell)},${Math.floor(xy[1] / cell)}`;
    grid.set(k, (grid.get(k) || 0) + 1);
  }
  return box => {
    let n = 0;
    for (let x = Math.floor(box.x / cell); x <= Math.floor((box.x + box.w) / cell); x++)
      for (let y = Math.floor(box.y / cell); y <= Math.floor((box.y + box.h) / cell); y++)
        if (grid.get(`${x},${y}`)) n++;
    return n;
  };
}

function placeLabels(items, markers, area, obstacles, density) {
  for (const item of items) {
    item.options = [];
    for (const [deg, angleCost] of ANGLES) {
      for (const [dist, ringCost] of RINGS) {
        const box = candidate(item, deg, dist);
        if (box.x < area[0] || box.y < area[1] || box.x + box.w > area[2] || box.y + box.h > area[3]) continue;
        let fixed = angleCost + ringCost + (density ? density(box) * 0.2 : 0);
        // A label must read as belonging to its own dot: no other dot may sit nearer to it.
        const own = rectDistance(item.m.x, item.m.y, box);
        for (const m of markers) if (m !== item.m && rectDistance(m.x, m.y, box) < own + 4) fixed += 150;
        for (const o of obstacles) if (overlap(box, o, 4)) fixed += 1000;
        for (const m of markers) {
          if (m !== item.m && circleRect(m.x, m.y, m.r + 4, box)) fixed += 700;
          if (box.leader && m !== item.m && segCircle(...box.leader, m.x, m.y, m.r + 2)) fixed += 250;
        }
        if (box.leader) for (const o of obstacles) if (segRect(...box.leader, o)) fixed += 400;
        item.options.push({...box, fixed});
      }
    }
    item.options.sort((a, b) => a.fixed - b.fixed);
  }
  const cost = (item, box) => {
    let c = box.fixed;
    for (const other of items) {
      if (other === item || !other.box) continue;
      const o = other.box;
      if (overlap(box, o, 5)) c += 1000;
      if (box.leader && segRect(...box.leader, o)) c += 400;
      if (o.leader && segRect(...o.leader, box)) c += 400;
      if (box.leader && o.leader && segSeg(...box.leader, ...o.leader)) c += 300;
    }
    return c;
  };
  const crowd = item => items.filter(o => Math.hypot(o.m.x - item.m.x, o.m.y - item.m.y) < 140).length;
  for (const item of [...items].sort((a, b) => crowd(b) - crowd(a))) {
    item.box = item.options.reduce((best, box) => (cost(item, box) < cost(item, best) ? box : best), item.options[0]);
  }
  for (let round = 0; round < 60; round++) {
    let changed = false;
    for (const item of items) {
      const current = cost(item, item.box);
      for (const box of item.options) {
        if (box.fixed >= current) break;
        if (cost(item, box) < current - 0.01) { item.box = box; changed = true; break; }
      }
    }
    if (!changed) break;
  }
  // Then anneal, so labels can trade places (one moving alone can't free the spot another needs).
  const random = mulberry32(items.length * 7919 + Math.round(items[0]?.m.x ?? 0));
  // Each pairwise penalty shows up in both items' costs, so halve the sum and add back half of each fixed cost.
  const total = () => items.reduce((n, item) => n + (cost(item, item.box) + item.box.fixed) / 2, 0);
  let best = items.map(i => i.box), bestTotal = total(), now = bestTotal;
  const steps = 60000;
  for (let step = 0; step < steps; step++) {
    const t = 900 * Math.pow(0.0004, step / steps);
    const item = items[Math.floor(random() * items.length)];
    const pick = item.options[Math.floor(Math.pow(random(), 2) * item.options.length)];
    const previous = item.box;
    const before = cost(item, previous);
    item.box = pick;
    const delta = cost(item, pick) - before;
    if (delta <= 0 || random() < Math.exp(-delta / t)) {
      now += delta;
      if (now < bestTotal - 0.01) { bestTotal = now = total(); best = items.map(i => i.box); }
    } else {
      item.box = previous;
    }
  }
  items.forEach((item, k) => { item.box = best[k]; });
  for (const item of items) {
    const c = cost(item, item.box);
    if (c >= 150) console.warn('label conflict', item.id, Math.round(c));
    if (window.DEBUG_LABEL === item.id) {
      console.log(item.id, 'chosen', JSON.stringify({x: Math.round(item.box.x), y: Math.round(item.box.y), d: item.box.dist, c: Math.round(c)}));
      for (const o of item.options.slice(0, 12)) console.log('  option', Math.round(o.x), Math.round(o.y), o.dist, 'fixed', Math.round(o.fixed), 'total', Math.round(cost(item, o)));
    }
  }
}

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// ---------- drawing ----------

function drawGround(path, frame, states, borders, agencies, project, dot) {
  ctx.save();
  if (frame) {
    ctx.beginPath();
    ctx.roundRect(frame[0], frame[1], frame[2], frame[3], 4);
    ctx.clip();
  }
  ctx.beginPath(); path(states); ctx.fillStyle = LAND; ctx.fill();
  ctx.beginPath(); path(borders); ctx.strokeStyle = PAPER; ctx.lineWidth = frame ? 1.6 : 1.2; ctx.stroke();
  for (const a of agencies) {
    ctx.fillStyle = COLOR[a.archive];
    ctx.globalAlpha = dot.alpha;
    for (const p of a.points) {
      const xy = project(p);
      if (!xy) continue;
      ctx.fillRect(xy[0] - dot.size / 2, xy[1] - dot.size / 2, dot.size, dot.size);
    }
  }
  ctx.restore();
}

function drawMarkers(markers, group) {
  for (const m of markers) {
    if (Math.hypot(m.x - m.x0, m.y - m.y0) > m.r + 1) {
      el('line', {class: 'tether', x1: m.x0, y1: m.y0, x2: m.x, y2: m.y}, group);
      el('circle', {cx: m.x0, cy: m.y0, r: 1.8, fill: '#242b28'}, group);
    }
  }
  for (const m of markers) {
    const color = COLOR[m.agency.archive];
    if (m.hollow) {
      el('circle', {cx: m.x, cy: m.y, r: m.r + 2, fill: PAPER}, group);
      el('circle', {cx: m.x, cy: m.y, r: m.r - 0.75, fill: PAPER, stroke: color, 'stroke-width': 2.5}, group);
    } else {
      el('circle', {cx: m.x, cy: m.y, r: m.r, fill: color, stroke: PAPER, 'stroke-width': 2}, group);
    }
  }
}

function drawLabels(items, group) {
  for (const item of items) {
    if (item.box.leader) {
      const [p, q] = item.box.leader;
      el('line', {class: 'leader', x1: p[0], y1: p[1], x2: q[0], y2: q[1]}, group);
    }
  }
  for (const item of items) {
    const b = item.box;
    const x = b.anchor === 'start' ? b.x : b.anchor === 'end' ? b.x + b.w : b.x + b.w / 2;
    const text = el('text', {'text-anchor': b.anchor}, group);
    const name = el('tspan', {class: 'name halo', x, y: b.y + 14}, text);
    name.textContent = item.lines[0];
    if (item.lines[1]) {
      const place = el('tspan', {class: 'place halo', x, y: b.y + 31}, text);
      place.textContent = item.lines[1];
    }
  }
}

function scaleBar(projection, inset, group) {
  const [x, y, w, h] = inset.frame;
  const center = projection.invert([x + w / 2, y + h / 2]);
  const miles = inset.scale;
  const deg = miles * 1.609344 / 111.32 / Math.cos(center[1] * Math.PI / 180);
  const a = projection([center[0] - deg / 2, center[1]]), b = projection([center[0] + deg / 2, center[1]]);
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const g = el('g', {class: 'scale', transform: `translate(${x + 16} ${y + h - 16})`}, group);
  el('line', {x1: 0, y1: 0, x2: len, y2: 0}, g);
  el('line', {x1: 0, y1: -5, x2: 0, y2: 0}, g);
  el('line', {x1: len, y1: -5, x2: len, y2: 0}, g);
  const t = el('text', {x: len + 7, y: 4, class: 'halo'}, g);
  t.textContent = `${miles} mi`;
}

// Context names go wherever they fit after the agencies are labeled, and are skipped otherwise.
function placeNames(projection, inset, items, markers, group, density) {
  const [x, y, w, h] = inset.frame;
  const taken = items.map(i => i.box);
  const names = [
    ...WATER.map(([text, lon, lat]) => ({text, at: [lon, lat], cls: 'water', font: 'italic 400 13px Inter', spacing: 0.02})),
    ...Object.entries(STATE_AT).map(([state, at]) => ({text: STATE_ABBR[state].toUpperCase(), at, cls: 'state', font: '600 11px Inter', spacing: 0.14})),
  ];
  for (const n of names) {
    const [px, py] = projection(n.at);
    measureCtx.font = n.font;
    const tw = measureCtx.measureText(n.text).width * (1 + n.spacing * 0.9);
    const box = {x: px - tw / 2, y: py - 8, w: tw, h: 14};
    if (box.x < x + 6 || box.y < y + 6 || box.x + box.w > x + w - 6 || box.y + box.h > y + h - 30) continue;
    if (taken.some(t => overlap(t, box, 6))) continue;
    if (markers.some(m => circleRect(m.x, m.y, m.r + 6, box))) continue;
    if (items.some(i => i.box.leader && segRect(...i.box.leader, box))) continue;
    if (density(box) > 1) continue;
    taken.push(box);
    const t = el('text', {class: n.cls, x: px, y: py + 4, 'text-anchor': 'middle'}, group);
    t.textContent = n.text;
  }
}

// A lon/lat box drawn as the projection bends it.
function boxPath(projection, [[w, s], [e, n]]) {
  const pts = [];
  const steps = 24;
  for (let i = 0; i <= steps; i++) pts.push([w + (e - w) * i / steps, n]);
  for (let i = 0; i <= steps; i++) pts.push([e, n - (n - s) * i / steps]);
  for (let i = 0; i <= steps; i++) pts.push([e - (e - w) * i / steps, s]);
  for (let i = 0; i <= steps; i++) pts.push([w, s + (n - s) * i / steps]);
  const xy = pts.map(p => projection(p));
  return {d: 'M' + xy.map(p => p.map(v => v.toFixed(1)).join(',')).join('L') + 'Z', xy};
}

// ---------- page ----------

async function main() {
  const [agencies, us, meta] = await Promise.all([
    fetch('data/agencies.json').then(r => r.json()),
    fetch('node_modules/us-atlas/states-10m.json').then(r => r.json()),
    fetch('data/meta.json').then(r => r.json()),
  ]);
  const longDate = iso => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC'});
  const detroitDay = agencies.find(a => a.id === 'ddot-detroit').footprint.match(/\d{4}-\d{2}-\d{2}/)[0];
  await document.fonts.load('800 30px "Big Shoulders Display"');
  await document.fonts.ready;

  const outside = new Set(['02', '15', '60', '66', '69', '72', '78']);
  const lower48 = {type: 'FeatureCollection', features: feature(us, us.objects.states).features.filter(f => !outside.has(f.id))};
  const borders = mesh(us, us.objects.states, (a, b) => a !== b && !outside.has(a.id) && !outside.has(b.id));
  for (const a of agencies) a.at = ANCHORS[a.id] ?? a.anchor;

  // Figures: agencies, feeds, states (by where each agency's anchor sits), archives.
  const states = new Set(agencies.map(a => lower48.features.find(f => geoContains(f, a.at))?.properties.name).filter(Boolean));
  const feeds = agencies.reduce((n, a) => n + a.feeds.length, 0);
  const counts = Object.fromEntries(ARCHIVES.map(x => [x.id, agencies.filter(a => a.archive === x.id).length]));

  document.getElementById('headline').textContent = `${agencies.length} transit agencies, one almanac`;
  document.getElementById('dek').innerHTML = '<span>Every agency Transit Almanac can analyze today, with vehicle positions from three GTFS-realtime archives.</span>'
    + '<span>Choose one and a few days, and the app works through those positions right in your browser.</span>';
  document.getElementById('figs').innerHTML = [['Agencies', agencies.length], ['Vehicle feeds', feeds], ['States', states.size], ['Archives', ARCHIVES.length]]
    .map(([l, v]) => `<div><dt>${l}</dt><dd>${v}</dd></div>`).join('');
  const dotSvg = (color, hollow) => `<svg width="16" height="16" viewBox="0 0 16 16">${hollow
    ? `<circle cx="8" cy="8" r="4.75" fill="${PAPER}" stroke="${color}" stroke-width="2.5"/>`
    : `<circle cx="8" cy="8" r="6" fill="${color}"/>`}</svg>`;
  const broward = agencies.find(a => a.id === 'broward-county-transit');
  document.getElementById('legend').innerHTML = '<li class="head">Where the vehicle positions come from</li>' + ARCHIVES.map(x =>
    `<li>${dotSvg(x.color)}${x.id}<span>${counts[x.id]} ${counts[x.id] === 1 ? 'agency' : 'agencies'}</span></li>`).join('')
    + `<li>${dotSvg(COLOR[broward.archive], true)}Archive no longer updating<span>1 agency</span></li>`;
  document.getElementById('note').textContent = 'Shading is every stop in each agency\'s newest archived schedule, and the '
    + 'dot sits at its busiest cluster of stops. Akron and Riverside stops come from the agencies\' own GTFS; Detroit\'s '
    + `shading is the streets its buses reported from on ${longDate(detroitDay).replace(/, \d{4}$/, '')}. Where two agencies share a downtown, their dots are nudged apart. `
    + `Agencies as listed in the app on ${longDate(meta.generated)}. Boundaries: U.S. Census Bureau, via us-atlas.`;

  const canvas = document.getElementById('ground');
  canvas.width = W * DPR; canvas.height = H * DPR;
  ctx.scale(DPR, DPR);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const insetOf = Object.fromEntries(INSETS.flatMap(i => i.members.map(id => [id, i])));
  const byId = Object.fromEntries(agencies.map(a => [a.id, a]));
  for (const id of Object.keys(LABELS)) if (!byId[id]) throw new Error(`no agency ${id}`);
  for (const a of agencies) if (!LABELS[a.id]) throw new Error(`no label for ${a.id}`);

  // Main map.
  const main = geoAlbers().fitExtent(MAIN.fit, lower48);
  drawGround(geoPath(main, ctx), null, lower48, borders, agencies, main, {size: 1.8, alpha: 0.26});
  const mainGroup = el('g', {id: 'main'});
  const insetRects = INSETS.map(i => ({x: i.frame[0] - 6, y: i.frame[1] - 40, w: i.frame[2] + 12, h: i.frame[3] + 46}));
  const boxes = INSETS.map(i => ({inset: i, ...boxPath(main, i.bounds)}));
  const boxRects = boxes.map(b => {
    const xs = b.xy.map(p => p[0]), ys = b.xy.map(p => p[1]);
    return {x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys)};
  });
  for (const [k, b] of boxes.entries()) {
    el('path', {class: 'box', d: b.d}, mainGroup);
    const r = boxRects[k];
    const t = el('text', {class: 'boxlabel halo', x: r.x + r.w / 2, y: r.y - 8, 'text-anchor': 'middle'}, mainGroup);
    t.textContent = b.inset.title;
  }
  const boxLabelRects = boxes.map((b, k) => {
    measureCtx.font = '600 13px Inter';
    const w = measureCtx.measureText(b.inset.title).width;
    return {x: boxRects[k].x + boxRects[k].w / 2 - w / 2, y: boxRects[k].y - 22, w, h: 18};
  });
  const mainMarkers = agencies.map(a => {
    const [x, y] = main(a.at);
    return {agency: a, x0: x, y0: y, x, y, r: insetOf[a.id] ? 3.5 : 5, hollow: a.id === 'broward-county-transit'};
  });
  dodge(mainMarkers.filter(m => !insetOf[m.agency.id]));
  const mainItems = mainMarkers.filter(m => !insetOf[m.agency.id]).map(m => ({id: m.agency.id, m, lines: LABELS[m.agency.id], ...measure(LABELS[m.agency.id])}));
  placeLabels(mainItems, mainMarkers, [MAIN.bounds[0], MAIN.bounds[1], MAIN.bounds[2], MAIN.bounds[3]],
    [...insetRects, ...boxRects, ...boxLabelRects], densityGrid(agencies, main, null));
  drawLabels(mainItems, mainGroup);
  drawMarkers(mainMarkers, mainGroup);

  // Insets.
  for (const inset of INSETS) {
    const [[w, s], [e, n]] = inset.bounds;
    const lon0 = (w + e) / 2, lat0 = (s + n) / 2;
    const [x, y, fw, fh] = inset.frame;
    const projection = geoConicEqualArea().parallels([s, n]).rotate([-lon0, 0]).center([0, lat0])
      .fitExtent([[x + 10, y + 10], [x + fw - 10, y + fh - 10]], {type: 'MultiPoint', coordinates: [[w, s], [e, s], [e, n], [w, n], [lon0, n], [lon0, s]]});
    drawGround(geoPath(projection, ctx), inset.frame, lower48, borders, agencies, projection, {size: 2, alpha: 0.28});
    const group = el('g', {id: inset.id});
    el('rect', {class: 'frame', x: x + 0.5, y: y + 0.5, width: fw - 1, height: fh - 1, rx: 4}, group);
    const title = el('text', {class: 'title', x, y: y - 12}, group);
    title.textContent = inset.title;
    const markers = inset.members.map(id => {
      const [mx, my] = projection(byId[id].at);
      return {agency: byId[id], x0: mx, y0: my, x: mx, y: my, r: 5.5, hollow: false};
    });
    dodge(markers);
    const items = markers.map(m => ({id: m.agency.id, m, lines: LABELS[m.agency.id], ...measure(LABELS[m.agency.id])}));
    const scaleRect = {x: x + 8, y: y + fh - 34, w: 110, h: 28};
    const density = densityGrid(agencies, projection, inset.frame);
    placeLabels(items, markers, [x + 8, y + 8, x + fw - 8, y + fh - 8], [scaleRect], density);
    scaleBar(projection, inset, group);
    placeNames(projection, inset, items, markers, group, density);
    drawLabels(items, group);
    drawMarkers(markers, group);
  }

  window.mapStats = {agencies: agencies.length, feeds, states: [...states].sort(), counts};
  window.mapReady = true;
}

main().catch(error => {
  console.error(error);
  document.body.dataset.error = String(error.stack || error);
});
