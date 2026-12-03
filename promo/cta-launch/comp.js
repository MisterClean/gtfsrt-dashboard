// CTA launch video for Transit Almanac. Every frame is a pure function of time:
// window.renderAt(t) draws the frame at t seconds and resolves once all
// footage on screen has decoded, so render.mjs can capture it.

export const FPS = 30;
export const DURATION = 60;

const $ = selector => document.querySelector(selector);
const F = 'footage/';

// ---------------------------------------------------------------- helpers
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const seg = (t, a, b) => clamp((t - a) / (b - a));
const lerp = (a, b, x) => a + (b - a) * x;
const E = {
  linear: x => x,
  out: x => 1 - (1 - x) ** 3,
  outQuart: x => 1 - (1 - x) ** 4,
  in: x => x ** 3,
  inOut: x => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2),
  inOutSine: x => -(Math.cos(Math.PI * x) - 1) / 2,
};

/** Keyframes [[t, ...values]], eased between neighbours. */
function track(t, keys, ease = E.inOut) {
  if (t <= keys[0][0]) return keys[0].slice(1);
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i][0]) {
      const x = ease(seg(t, keys[i - 1][0], keys[i][0]));
      return keys[i].slice(1).map((v, k) => lerp(keys[i - 1][k + 1], v, x));
    }
  }
  return keys[keys.length - 1].slice(1);
}

const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, x) => {
  const [p, q] = [hex(a), hex(b)];
  return `rgb(${p.map((v, i) => Math.round(lerp(v, q[i], x))).join(',')})`;
};

// ---------------------------------------------------------------- tokens (DESIGN.md)
const LIGHT = {
  paper: '#fbfaf7', surface: '#f2f0ea', 'surface-2': '#e8e6de', ink: '#242b28', muted: '#5d5f56', faint: '#6f7068',
  rule: '#dcded5', 'rule-strong': '#bfc4b8', copper: '#ac4d2b', 'on-copper': '#ffffff', orange: '#c8541a',
};
const DARK = {
  paper: '#171715', surface: '#20201d', 'surface-2': '#2b2b27', ink: '#f0efec', muted: '#bdbcb1', faint: '#94928a',
  rule: '#33332f', 'rule-strong': '#4c4b46', copper: '#e0855f', 'on-copper': '#1a120e', orange: '#e0702c',
};
const SPEED = {
  light: ['#9f2a22', '#df4a3f', '#f19c82', '#a8a59c', '#8db8ee', '#3a86e0', '#164f98'],
  dark: ['#ff8a75', '#e8604f', '#bf6a52', '#6c6a64', '#3c6ea8', '#4c92e6', '#93c5f8'],
};
const BUS_LABELS = ['under 5', '5–8', '8–10', '10–13', '13–16', '16–20', '20+'];
const RAIL_LABELS = ['under 10', '10–15', '15–20', '20–28', '28–36', '36–45', '45+'];

// Dark is the app's presenting theme: the two map scenes use it.
const THEME = [[0, 0], [18.98, 0], [19.24, 1], [27.98, 1], [28.24, 0], [48.98, 0], [49.24, 1], [54.2, 1], [54.44, 0], [60, 0]];
const dark = t => track(t, THEME, E.inOutSine)[0];

// ---------------------------------------------------------------- layout
const PANEL = {x: 664, y: 152, w: 1160, h: 808};
const NET = {x: 1440, y: 512, s: 18.6}; // the Loop's position on stage, px per km

const CHAPTERS = [
  ['Start', 4.6], ['Overview', 12.0], ['Speed map', 19.0], ['Delay hotspots', 28.0],
  ['Routes', 34.0], ['Reliability', 44.0], ['Rail', 49.0],
];
const CHAPTERS_END = 54.6;

const SCOPES = [
  [0, 'Chicago Transit Authority · Bus · Mon–Fri, Nov 16–20, 2026 · 5 service days · 124 routes'],
  [49.0, 'Chicago Transit Authority · Rail · Mon–Fri, Nov 16–20, 2026 · 8 lines · GPS speeds'],
  [54.6, 'Vehicle positions: Chicago Transit Alerts · Schedules: CTA GTFS via the Transit Almanac archive'],
];

// ---------------------------------------------------------------- footage
const range = (prefix, a, b, pad = 2) => Array.from({length: b - a + 1}, (_, i) => `${prefix}${String(a + i).padStart(pad, '0')}.jpg`);

let meta;

function buildShots() {
  const analyze = meta.analyze; // [{name, t}] real capture times
  const lastT = analyze[analyze.length - 1].t;
  const mapZoom = [...range(`${F}mapdark/z`, 0, 13), `${F}mapdark/zoomed.jpg`];
  const mapHours = range(`${F}mapdark/h`, 4, 16);
  const railZoom = [...range(`${F}raildark/z`, 0, 9), `${F}raildark/zoomed.jpg`];
  const railHours = range(`${F}raildark/h`, 4, 24);
  const routes = range(`${F}routes/s`, 0, 89, 3);
  return [
    // Start: choose the agency and the days.
    {src: `${F}picker/closed.jpg`, t0: 4.4, enter: 'panel', cam: [[4.4, 800, 450, 0.9], [5.45, 640, 300, 1.22]]},
    {src: `${F}picker/open.jpg`, t0: 5.5, cam: [[5.5, 640, 300, 1.22], [6.25, 630, 318, 1.3]]},
    {src: `${F}picker/hover.jpg`, t0: 6.25, cam: [[6.25, 630, 318, 1.3], [6.95, 632, 320, 1.31]]},
    {src: `${F}picker/closed.jpg`, t0: 6.95, cam: [[6.95, 632, 320, 1.31], [7.4, 880, 300, 1.3]]},
    {src: `${F}datepicker/open.jpg`, t0: 7.4, cam: [[7.4, 880, 300, 1.3], [8.45, 975, 300, 1.42]]},
    {src: `${F}analyze/pre.jpg`, t0: 8.45, enter: 'wipe', cam: [[8.45, 720, 330, 1.02], [9.5, 560, 320, 1.22]]},
    {
      t0: 9.5, cam: [[9.5, 560, 320, 1.22], [9.9, 760, 190, 1.2], [10.9, 780, 300, 1.0], [12.0, 800, 450, 0.9]],
      frame: t => {
        // Real elapsed time compressed about 20x, so the copper progress line visibly walks the days.
        const x = E.inOutSine(seg(t, 9.55, 11.75)) * lastT;
        let i = 0;
        while (i < analyze.length - 1 && analyze[i + 1].t <= x) i++;
        return `${F}analyze/${analyze[i].name}`;
      },
    },
    // Overview: the figures, the finding, the day.
    {src: `${F}overview/top.jpg`, t0: 12.0, enter: 'wipe', cam: [[12.0, 800, 450, 0.9], [13.0, 700, 212, 1.42], [15.6, 718, 216, 1.47], [16.7, 735, 520, 1.1]]},
    {src: `${F}overview/full.jpg`, t0: 16.7, cam: [[16.7, 735, 520, 1.1], [18.1, 690, 1110, 1.22], [19.0, 690, 1120, 1.26]]},
    // Speed map in the dark theme: zoom in, then drag through the day.
    {src: `${F}mapdark/wide.jpg`, t0: 19.0, enter: 'wipe', cam: [[19.0, 746, 470, 1.08]]},
    {t0: 19.55, cam: [[19.55, 746, 470, 1.08]], frame: t => mapZoom[Math.min(mapZoom.length - 1, Math.floor(seg(t, 19.55, 21.0) * mapZoom.length))]},
    {
      t0: 21.1, cam: [[21.1, 746, 470, 1.08], [25.4, 746, 470, 1.08], [28.0, 700, 410, 1.32]],
      frame: t => mapHours[Math.min(mapHours.length - 1, Math.floor(hourFloat(t) - 4))],
    },
    // Delay hotspots.
    {src: `${F}hotspots/top.jpg`, t0: 28.0, enter: 'wipe', cam: [[28.0, 898, 470, 0.9], [29.3, 700, 610, 1.15], [30.6, 1000, 560, 1.0], [31.3, 1010, 550, 1.02]]},
    {src: `${F}hotspots/selected.jpg`, t0: 31.3, cam: [[31.3, 760, 420, 1.02], [34.0, 650, 360, 1.32]]},
    // Routes, then one route, then every trip.
    {t0: 34.0, enter: 'wipe', cam: [[34.0, 770, 450, 1.0], [36.5, 770, 470, 1.05]], frame: t => routes[Math.min(routes.length - 1, Math.floor(E.inOutSine(seg(t, 34.3, 36.4)) * 70))]},
    {src: `${F}route66/top.jpg`, t0: 36.5, enter: 'wipe', cam: [[36.5, 650, 300, 1.3], [38.3, 690, 290, 1.38]]},
    {src: `${F}route66/heat.jpg`, t0: 38.3, cam: [[38.3, 895, 400, 0.9], [40.2, 700, 380, 1.16]]},
    {src: `${F}route66/stringline.jpg`, t0: 40.2, enter: 'wipe', cam: [[40.2, 880, 440, 0.9], [44.0, 1060, 420, 1.42]]},
    // Reliability.
    {src: `${F}reliability/top.jpg`, t0: 44.0, enter: 'wipe', cam: [[44.0, 898, 400, 0.9], [45.6, 720, 312, 1.12], [46.6, 720, 312, 1.14], [49.0, 600, 640, 1.34]]},
    // Rail, dark.
    {src: `${F}raildark/wide.jpg`, t0: 49.0, enter: 'wipe', cam: [[49.0, 746, 500, 1.08]]},
    {t0: 49.55, cam: [[49.55, 746, 500, 1.08]], frame: t => railZoom[Math.min(railZoom.length - 1, Math.floor(seg(t, 49.55, 51.0) * railZoom.length))]},
    {t0: 51.1, cam: [[51.1, 746, 500, 1.08], [54.6, 740, 480, 1.2]], frame: t => railHours[Math.min(railHours.length - 1, Math.floor(seg(t, 51.2, 54.3) * railHours.length))]},
  ];
}

/** The map's hour while the pointer drags the time control from 4 AM to 4 PM. */
function hourFloat(t) {
  return 4 + 12 * E.inOutSine(seg(t, 21.55, 25.0));
}

const WIPE = 0.42;
const PANEL_IN = [4.4, 4.86];
const PANEL_OUT = [54.5, 54.96];

// Pointer keys in the active shot's CSS pixels: [t, x, y]. Clicks: [t].
const POINTER = [
  {from: 4.75, to: 9.65, keys: [
    [4.75, 980, 470], [5.4, 600, 29], [5.55, 600, 29], [6.15, 560, 113], [6.85, 560, 113],
    [7.3, 862, 29], [7.45, 862, 29], [7.8, 962, 346], [7.9, 962, 346], [8.25, 1107, 346], [8.4, 1107, 346],
    [8.55, 760, 560], [9.25, 297, 351], [9.65, 297, 351],
  ], clicks: [5.45, 6.85, 7.35, 7.85, 8.3, 9.3]},
  {from: 21.0, to: 25.7, drag: true, clicks: [21.45]},
  {from: 29.4, to: 31.55, keys: [[29.4, 640, 640], [30.9, 1385, 452], [31.55, 1385, 452]], clicks: [31.05]},
];

// ---------------------------------------------------------------- captions
const CAPTIONS = [
  {t0: 0.4, t1: 4.35, wide: true, size: 188, kicker: 'New in Transit Almanac', hl: ['CTA has', 'arrived.'],
    body: 'Chicago bus and rail performance, measured street by street and hour by hour from public data, right in your browser.', bodyAt: 1.25},
  {t0: 4.8, t1: 8.35, kicker: 'Start', hl: ['Pick CTA.', 'Pick your days.'],
    body: 'Chicago Transit Authority Bus and Rail are new in the agency list.'},
  {t0: 8.6, t1: 11.85, kicker: 'Start', hl: ['Your browser', 'does the rest.'],
    body: 'It reads the public archive and runs every calculation on your device. No account, no upload.'},
  {t0: 12.2, t1: 18.85, kicker: 'Overview · Mon–Fri, Nov 16–20', hl: ['A week of', 'CTA buses.'],
    figs: [['9.9', 'mph', 'Operating speed, stops included'], ['58%', '', 'On time at timepoints'], ['16,631', '', 'Trips observed a day'], ['124', '', 'Routes measured']]},
  {t0: 19.3, t1: 27.8, kicker: 'Speed map', hl: ['Every street.', 'Every hour.'],
    body: 'Average bus speed on every street, hour by hour. The slowest streets draw widest.', legend: 'bus',
    figs: [['34%', '', 'Of streets under 8 mph at 4 PM, the slowest hour']], figsAt: 25.3},
  {t0: 28.25, t1: 33.85, kicker: 'Delay hotspots', hl: ['Where buses', 'lose the', 'most time.'],
    figs: [['3,460', '', 'Vehicle hours lost a day, against each street’s own freest hours'], ['No. 1', '', 'Wacker & State to Washington & Wabash: 28 hours a day']], figsAt: 29.1, figStep: 2.2},
  {t0: 34.2, t1: 39.95, kicker: 'Routes', hl: ['Every route.'],
    body: 'All 124 routes side by side. Open one to see where and when it slows, block by block and hour by hour.'},
  {t0: 40.25, t1: 43.85, kicker: 'Route 66 Chicago · Fri, Nov 20, 3–7 PM', hl: ['Every trip.'],
    body: 'Each line is one bus. Orange marks buses bunched closer than a quarter of the scheduled headway.', legend: 'string'},
  {t0: 44.25, t1: 48.85, kicker: 'Reliability', hl: ['On time?', 'Evenly', 'spaced?'],
    figs: [['58%', '', 'On time at timepoints'], ['9%', '', 'Bunched on frequent service'], ['2.3', 'min', 'Excess wait on frequent service']], figsAt: 45.0},
  {t0: 49.3, t1: 54.35, kicker: 'Rail', hl: ['And the ‘L’,', 'too.'],
    body: 'All eight lines, with GPS speeds street by street and hour by hour.', legend: 'rail'},
  {t0: 55.0, t1: 99, wide: true, size: 188, kicker: 'Now in Transit Almanac', hl: ['CTA bus', '& rail.'],
    body: 'Choose Chicago Transit Alerts in the agency list. No account, no upload.', bodyAt: 55.9, cta: 'transitalmanac.app', ctaAt: 56.4},
];

// ---------------------------------------------------------------- DOM build
let shots = [];
let caps = [];
let chapterEls = [];
let scopeEls = [];
let net;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function buildCaption(def) {
  const root = el('div', `cap${def.wide ? ' wide' : ''}`);
  const kicker = el('div', 'kicker');
  const bar = el('i');
  const kt = el('b', '', def.kicker);
  kicker.append(bar, kt);
  root.append(kicker);
  const hl = el('div', 'hl');
  const lines = def.hl.map(text => {
    const ln = el('span', 'ln');
    const inner = el('span', '', text);
    ln.append(inner);
    hl.append(ln);
    return inner;
  });
  root.append(hl);
  let body;
  if (def.body) {
    body = el('p', 'body', def.body);
    root.append(body);
  }
  let legend;
  if (def.legend) {
    legend = el('div', 'legend');
    if (def.legend === 'string') {
      legend.innerHTML = '<span class="sw"><i class="line" style="background:var(--ink);height:2px"></i>Observed</span>' +
        '<span class="sw"><i class="line" style="background:var(--rule-strong);height:2px"></i>Scheduled</span>' +
        '<span class="sw"><i class="line" style="background:var(--orange);height:4px"></i>Bunched</span>';
    } else {
      const labels = def.legend === 'rail' ? RAIL_LABELS : BUS_LABELS;
      legend.innerHTML = '<span class="unit">mph</span>' + labels.map((label, i) => `<span class="sw"><i data-c="${i}"></i>${label}</span>`).join('');
    }
    root.append(legend);
  }
  const figs = [];
  if (def.figs) {
    const wrap = el('div', 'figs');
    for (const [value, unit, label] of def.figs) {
      const fig = el('div', `fig${/^No\./.test(value) ? ' disp' : ''}`);
      const r = el('div', 'r');
      const v = el('div', 'v');
      const num = el('span', '', value);
      v.append(num);
      if (unit) v.append(el('small', '', unit));
      const l = el('div', 'l', label);
      fig.append(r, v, l);
      wrap.append(fig);
      figs.push({fig, r, v, num, l, value});
    }
    root.append(wrap);
  }
  let cta;
  if (def.cta) {
    cta = el('div', 'cta');
    cta.innerHTML = `<span>${def.cta}</span><svg viewBox="0 0 20 20"><path d="M4 10h11M11 5l5 5-5 5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    root.append(cta);
  }
  $('#captions').append(root);
  return {def, root, bar, kt, hl, lines, body, legend, figs, cta};
}

/** Shrink a headline until its longest line fits the column. */
function fitHeadline(cap) {
  const base = cap.def.size ?? 112;
  cap.root.style.display = 'block';
  cap.hl.style.fontSize = `${base}px`;
  const width = cap.root.clientWidth;
  const widest = Math.max(...cap.lines.map(line => line.getBoundingClientRect().width));
  if (widest > width) cap.hl.style.fontSize = `${Math.floor(base * width / widest)}px`;
  cap.root.style.display = 'none';
}

async function load(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

// ---------------------------------------------------------------- network canvas
async function buildNetwork() {
  const data = await (await fetch(`${F}network.json`)).json();
  const toPath = pts => {
    const p = new Path2D();
    p.moveTo(pts[0], -pts[1]);
    for (let i = 2; i < pts.length; i += 2) p.lineTo(pts[i], -pts[i + 1]);
    return p;
  };
  const bus = data.bus.map(s => ({path: toPath(s.p), d: s.d, h: s.h, a: s.a}));
  return {bus, maxD: bus[bus.length - 1].d};
}

function drawNetwork(t) {
  const canvas = $('#net');
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, 1920, 1080);
  const intro = t < 4.95;
  const end = t >= 54.4;
  if (!intro && !end) {
    $('#netlegend').style.display = 'none';
    return false;
  }
  // Reveal outward from the Loop; then color by speed class.
  const reveal = intro ? E.outQuart(seg(t, 0.25, 3.0)) : E.outQuart(seg(t, 54.5, 56.2));
  const colored = intro ? E.inOut(seg(t, 2.75, 3.5)) : E.inOut(seg(t, 55.3, 56.1));
  const fade = intro ? 1 - seg(t, 4.55, 4.95) : 1;
  const radius = reveal * net.maxD * 1.02;
  const hourIndex = 16 - 4; // 4 PM, the slowest hour
  const classOf = s => (intro ? Number(s.h[hourIndex]) : s.a) - 1; // -1 means not measured
  const {x, y, s} = NET;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 113, 1920, 1000 - 113);
  ctx.clip();
  ctx.setTransform(s, 0, 0, s, x, y);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const colors = SPEED.light;
  // Unmeasured and base network in ink, as the drawing arrives.
  ctx.globalAlpha = fade * (1 - colored * 0.82);
  ctx.strokeStyle = LIGHT.ink;
  ctx.lineWidth = 1.25 / s;
  for (const seg of net.bus) {
    if (seg.d > radius) break;
    ctx.stroke(seg.path);
  }
  if (colored > 0) {
    // Fast classes first, slow streets drawn wider and on top (DESIGN.md: slow-street emphasis).
    ctx.globalAlpha = fade * colored;
    for (let c = 6; c >= 0; c--) {
      ctx.strokeStyle = colors[c];
      ctx.lineWidth = (c <= 2 ? 2.3 : 1.4) / s;
      for (const seg of net.bus) {
        if (seg.d > radius) break;
        if (classOf(seg) === c) ctx.stroke(seg.path);
      }
    }
  }
  ctx.restore();
  // Legend beside the map, like the app's SpeedLegend under each map.
  const legend = $('#netlegend');
  const lp = intro ? seg(t, 3.0, 3.5) * (1 - seg(t, 4.4, 4.7)) : seg(t, 55.8, 56.3);
  legend.style.display = lp > 0 ? 'block' : 'none';
  legend.style.opacity = E.out(lp);
  legend.style.left = '1648px';
  legend.style.top = intro ? '600px' : '640px';
  legend.style.transform = `translateY(${(1 - E.out(lp)) * 12}px)`;
  legend.dataset.mode = intro ? 'intro' : 'end';
  return true;
}

function legendHTML(mode) {
  const rows = BUS_LABELS.map((label, i) =>
    `<div style="display:flex;align-items:center;gap:10px;height:30px"><i style="width:20px;height:20px;border-radius:2px;background:${SPEED.light[i]}"></i>${label}</div>`).join('');
  const head = mode === 'intro'
    ? '<div class="hour">4 PM</div><div style="margin-bottom:14px;color:var(--ink)">8.3 mph across the network</div>'
    : '<div class="hour">All day</div><div style="margin-bottom:14px;color:var(--ink)">9.9 mph operating speed</div>';
  return `${head}<div style="font-weight:600;color:var(--ink);margin-bottom:4px">mph</div>${rows}`;
}

// ---------------------------------------------------------------- render
function cameraAt(shot, t) {
  let [cx, cy, z] = track(t, shot.cam);
  const iw = shot.iw, ih = shot.ih;
  z = Math.max(z, PANEL.w / iw, PANEL.h / ih);
  const w2 = PANEL.w / 2 / z, h2 = PANEL.h / 2 / z;
  cx = iw > 2 * w2 ? clamp(cx, w2, iw - w2) : iw / 2;
  cy = ih > 2 * h2 ? clamp(cy, h2, ih - h2) : ih / 2;
  return {cx, cy, z};
}

function toStage(cam, x, y) {
  return [PANEL.x + PANEL.w / 2 + (x - cam.cx) * cam.z, PANEL.y + PANEL.h / 2 + (y - cam.cy) * cam.z];
}

function activeShot(t) {
  let index = -1;
  for (let i = 0; i < shots.length; i++) if (t >= shots[i].t0) index = i;
  return index;
}

function setTheme(t) {
  const d = dark(t);
  const root = document.documentElement.style;
  for (const key of Object.keys(LIGHT)) root.setProperty(`--${key}`, mix(LIGHT[key], DARK[key], d));
  for (const node of document.querySelectorAll('.legend i[data-c]')) {
    node.style.background = mix(SPEED.light[node.dataset.c], SPEED.dark[node.dataset.c], d);
  }
  return d;
}

function renderCaption(cap, t) {
  const {def} = cap;
  const visible = t >= def.t0 - 0.01 && t <= def.t1 + 0.01;
  cap.root.style.display = visible ? 'block' : 'none';
  if (!visible) return;
  const outP = E.in(seg(t, def.t1 - 0.38, def.t1));
  // Kicker: a copper bar draws, then its words slide in.
  const kb = E.out(seg(t, def.t0, def.t0 + 0.35));
  cap.bar.style.transform = `scaleX(${kb * (1 - outP)})`;
  const kt = E.out(seg(t, def.t0 + 0.1, def.t0 + 0.5));
  cap.kt.style.opacity = kt * (1 - outP);
  cap.kt.style.transform = `translateX(${(1 - kt) * -14}px)`;
  // Headline lines rise out of their rules, one after another.
  cap.lines.forEach((line, i) => {
    const p = E.outQuart(seg(t, def.t0 + 0.12 + i * 0.09, def.t0 + 0.72 + i * 0.09));
    const o = E.in(seg(t, def.t1 - 0.4 + i * 0.04, def.t1 - 0.04 + i * 0.04));
    line.style.transform = `translateY(${((1 - p) - o) * 106}%)`;
  });
  const bodyAt = def.bodyAt ?? def.t0 + 0.55;
  if (cap.body) {
    const p = E.out(seg(t, bodyAt, bodyAt + 0.5));
    cap.body.style.opacity = p * (1 - outP);
    cap.body.style.transform = `translateY(${(1 - p) * 16}px)`;
  }
  if (cap.legend) {
    const p = E.out(seg(t, bodyAt + 0.3, bodyAt + 0.8));
    cap.legend.style.opacity = p * (1 - outP);
    cap.legend.style.transform = `translateY(${(1 - p) * 12}px)`;
  }
  const figsAt = def.figsAt ?? def.t0 + 0.6;
  const step = def.figStep ?? 0.22;
  cap.figs.forEach((f, i) => {
    const a = figsAt + i * step;
    const rp = E.out(seg(t, a, a + 0.45));
    f.r.style.transform = `scaleX(${rp})`;
    f.r.style.opacity = 1 - outP;
    const vp = E.out(seg(t, a + 0.08, a + 0.5));
    f.v.style.opacity = vp * (1 - outP);
    f.v.style.transform = `translateY(${(1 - vp) * 14}px)`;
    f.l.style.opacity = E.out(seg(t, a + 0.25, a + 0.7)) * (1 - outP);
    f.num.textContent = countUp(f.value, E.outQuart(seg(t, a + 0.05, a + 1.1)));
  });
  if (cap.cta) {
    const p = E.out(seg(t, def.ctaAt, def.ctaAt + 0.5));
    cap.cta.style.opacity = p;
    cap.cta.style.transform = `translateY(${(1 - p) * 16}px)`;
  }
}

/** Count a figure up from zero, keeping its format: "16,631", "9.9", "58%". */
function countUp(value, p) {
  const m = value.match(/^([\d,]+)(\.(\d+))?(.*)$/);
  if (!m) return value;
  const target = Number(m[1].replaceAll(',', '') + (m[2] ?? ''));
  const decimals = m[3]?.length ?? 0;
  const n = target * p;
  return n.toLocaleString('en-US', {minimumFractionDigits: decimals, maximumFractionDigits: decimals}) + m[4];
}

function renderChrome(t) {
  // Rules draw in on the first beat; the copper progress line runs the whole minute.
  const rp = E.out(seg(t, 0.05, 0.7));
  $('#rule-top').style.transform = `scaleX(${rp})`;
  $('#rule-bottom').style.transform = `scaleX(${rp})`;
  $('#progress').style.width = `${1920 * t / DURATION}px`;
  const bp = E.out(seg(t, 0.15, 0.6));
  $('.brand').style.opacity = bp;
  // Chapters arrive one by one, then a pill follows the report on screen.
  chapterEls.forEach((node, i) => {
    const p = E.out(seg(t, 0.5 + i * 0.07, 0.9 + i * 0.07));
    node.style.opacity = p;
    let on = false;
    if (t >= CHAPTERS[i][1] && t < (CHAPTERS[i + 1]?.[1] ?? CHAPTERS_END)) on = true;
    node.classList.toggle('on', on);
  });
  const pill = $('#pill');
  const visible = t >= CHAPTERS[0][1] - 0.2 && t < CHAPTERS_END + 0.3;
  pill.style.opacity = E.out(seg(t, CHAPTERS[0][1] - 0.2, CHAPTERS[0][1] + 0.2)) * (1 - seg(t, CHAPTERS_END, CHAPTERS_END + 0.3));
  if (visible) {
    let i = 0;
    for (let k = 0; k < CHAPTERS.length; k++) if (t >= CHAPTERS[k][1] - 0.22) i = k;
    const a = chapterEls[Math.max(0, i - 1)], b = chapterEls[i];
    const x = E.inOut(seg(t, CHAPTERS[i][1] - 0.22, CHAPTERS[i][1] + 0.18));
    const from = i === 0 ? b : a;
    pill.style.left = `${lerp(from.offsetLeft, b.offsetLeft, x)}px`;
    pill.style.width = `${lerp(from.offsetWidth, b.offsetWidth, x)}px`;
  }
  // Scope line crossfades between bus, rail and sources.
  scopeEls.forEach((node, i) => {
    const a = SCOPES[i][0], b = SCOPES[i + 1]?.[0] ?? 99;
    const p = (i === 0 ? E.out(seg(t, 0.6, 1.2)) : E.out(seg(t, a, a + 0.45))) * (1 - seg(t, b - 0.3, b));
    node.style.opacity = p;
    node.style.transform = `translateY(${(1 - Math.min(1, p * 1.2)) * 8}px)`;
  });
}

const pending = new Set();

function renderShots(t) {
  const panel = $('#panel');
  const inP = E.inOut(seg(t, ...PANEL_IN));
  const outP = E.inOut(seg(t, ...PANEL_OUT));
  const showPanel = inP > 0 && outP < 1;
  panel.style.display = showPanel ? 'block' : 'none';
  if (!showPanel) return null;
  // The panel rises into place on a copper edge, and leaves the same way.
  panel.style.clipPath = `inset(${(1 - inP) * 100}% -2px ${outP * 100}% -2px round 6px)`;
  const edge = $('#panel-edge');
  const edgeY = inP < 1 ? (1 - inP) * PANEL.h : outP > 0 ? (1 - outP) * PANEL.h - 3 : null;
  edge.style.display = edgeY === null ? 'none' : 'block';
  if (edgeY !== null) edge.style.top = `${edgeY}px`;

  const active = activeShot(t);
  let current = null;
  shots.forEach((shot, i) => {
    const next = shots[i + 1];
    const until = next ? next.t0 + (next.enter === 'wipe' ? WIPE : 0) : 99;
    const on = t >= shot.t0 && t < until && i <= active;
    shot.node.style.display = on ? 'block' : 'none';
    if (!on) return;
    const cam = cameraAt(shot, t);
    if (i === active) current = {shot, cam};
    const src = shot.frame ? shot.frame(t) : shot.src;
    if (shot.img.dataset.src !== src) {
      shot.img.dataset.src = src;
      shot.img.src = src;
      pending.add(shot.img.decode().catch(() => {}));
    }
    shot.img.style.transform = `translate(${PANEL.w / 2 - cam.cx * cam.z}px, ${PANEL.h / 2 - cam.cy * cam.z}px) scale(${cam.z / 2})`;
    // A wipe reveals the new shot from the bottom on a copper edge.
    if (shot.enter === 'wipe') {
      const p = E.inOut(seg(t, shot.t0, shot.t0 + WIPE));
      shot.node.style.clipPath = p < 1 ? `inset(${(1 - p) * 100}% 0 0 0)` : 'none';
      shot.edge.style.display = p > 0 && p < 1 ? 'block' : 'none';
      shot.edge.style.top = `${(1 - p) * PANEL.h}px`;
    }
  });
  return current;
}

function pointerPosition(t, current) {
  for (const p of POINTER) {
    if (t < p.from || t > p.to || !current) continue;
    const fade = E.out(seg(t, p.from, p.from + 0.2)) * (1 - seg(t, p.to - 0.2, p.to));
    let x, y;
    if (p.drag) {
      const h = hourFloat(t);
      const lo = Math.floor(h), hi = Math.min(16, lo + 1);
      const dots = meta.dots.mapdark;
      const a = dots[`h${String(lo).padStart(2, '0')}`], b = dots[`h${String(hi).padStart(2, '0')}`];
      x = lerp(a[0], b[0], h - lo);
      y = lerp(a[1], b[1], h - lo);
    } else {
      [x, y] = track(t, p.keys, E.inOut);
    }
    return {pos: toStage(current.cam, x, y), fade, clicks: p.clicks, drag: p.drag, from: p.from};
  }
  return null;
}

function renderPointer(t, current) {
  const pointer = $('#pointer');
  const ripple = $('#ripple');
  const state = pointerPosition(t, current);
  pointer.style.display = state ? 'block' : 'none';
  ripple.style.display = 'none';
  if (!state) return;
  const [x, y] = state.pos;
  let press = 0;
  for (const c of state.clicks) {
    press = Math.max(press, 1 - Math.abs(t - c) / 0.12);
    const r = seg(t, c, c + 0.5);
    if (r > 0 && r < 1) {
      ripple.style.display = 'block';
      ripple.style.left = `${x + 3}px`;
      ripple.style.top = `${y + 3}px`;
      ripple.style.opacity = (1 - r) * state.fade;
      ripple.style.transform = `scale(${0.25 + E.out(r) * 0.9})`;
    }
  }
  // While dragging, the pointer stays pressed.
  if (state.drag && t > state.clicks[0]) press = Math.max(press, 0.6);
  const scale = 1 - 0.12 * clamp(press);
  pointer.style.opacity = state.fade;
  pointer.style.transform = `translate(${x - 3}px, ${y - 3}px) scale(${scale})`;
}

let lastLegend = '';

window.renderAt = async function renderAt(t) {
  setTheme(t);
  renderChrome(t);
  drawNetwork(t);
  const mode = $('#netlegend').dataset.mode;
  if (mode && mode !== lastLegend) {
    $('#netlegend').innerHTML = legendHTML(mode);
    lastLegend = mode;
  }
  const current = renderShots(t);
  renderPointer(t, current);
  for (const cap of caps) renderCaption(cap, t);
  await Promise.all([...pending]);
  pending.clear();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};

async function init() {
  meta = await (await fetch(`${F}meta.json`)).json();
  await document.fonts.load('800 100px "Big Shoulders Display"');
  await document.fonts.ready;
  // Chapters.
  const nav = $('#chapters');
  chapterEls = CHAPTERS.map(([name]) => {
    const node = el('span', '', name);
    nav.append(node);
    return node;
  });
  scopeEls = SCOPES.map(([, text]) => {
    const node = el('span', '', text);
    $('#scope').append(node);
    return node;
  });
  // Captions, with headlines fitted to the column.
  caps = CAPTIONS.map(buildCaption);
  for (const cap of caps) fitHeadline(cap);
  // Footage layers. Every shot's frames share one size, so the first frame sets it.
  shots = buildShots();
  const panel = $('#panel');
  for (const shot of shots) {
    const first = shot.frame ? shot.frame(shot.t0) : shot.src;
    const probe = await load(first);
    shot.iw = probe.naturalWidth / 2;
    shot.ih = probe.naturalHeight / 2;
    shot.node = el('div', 'shot');
    shot.img = el('img');
    shot.edge = el('div', 'edge');
    shot.node.append(shot.img, shot.edge);
    panel.insertBefore(shot.node, $('#panel-edge'));
  }
  net = await buildNetwork();
  const t = Number(new URLSearchParams(location.search).get('t') ?? 0);
  await window.renderAt(t);
  window.compReady = true;
}

init().catch(error => {
  document.body.dataset.error = String(error?.stack ?? error);
  console.error(error);
});
