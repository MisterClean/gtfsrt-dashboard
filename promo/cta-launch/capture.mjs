// Capture real footage of transitalmanac.app analyzing CTA data.
// Usage: node capture.mjs warm picker datepicker analyze overview mapdark raildark geojson hotspots routes route66 reliability
// `warm` analyzes the week for bus and rail first, so later shots read cached days.
// Set PROXY=http://host:port when outbound HTTPS needs a proxy.
import {chromium} from '../../node_modules/playwright/index.mjs';
import fs from 'node:fs';

const dir = `${new URL('.', import.meta.url).pathname}footage/`;
const OUT = dir;
fs.mkdirSync(dir, {recursive: true});
const proxy = process.env.PROXY ? {server: process.env.PROXY} : undefined;
const FROM = '2026-11-16', TO = '2026-11-20';
const W = 1600, H = 900, DSF = 2;

async function open({feed = 'cta-bus', theme = 'light', view = 'overview', profile = '.profile', extra = ''} = {}) {
  const ctx = await chromium.launchPersistentContext(`${dir}${profile}`, {
    headless: true, executablePath: process.env.CHROME_PATH || undefined, proxy,
    viewport: {width: W, height: H}, deviceScaleFactor: DSF, colorScheme: theme,
    acceptDownloads: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  page.on('pageerror', e => console.log('pageerror', e.message));
  await page.goto(`https://transitalmanac.app/?source=chicago-transit-alerts&feed=${feed}&from=${FROM}&to=${TO}&view=${view}${extra}`);
  await page.waitForFunction(() => window.__transit?.boot.step === 'ready', null, {timeout: 90000});
  await page.evaluate(t => window.__transit.setTheme(t), theme);
  return {ctx, page};
}

async function ready(page) {
  await page.waitForFunction(() => window.__transit.overview && window.__transit.routes.length && !window.__transit.running, null, {timeout: 120000});
}

function folder(name) {
  const d = `${OUT}${name}/`;
  fs.rmSync(d, {recursive: true, force: true});
  fs.mkdirSync(d, {recursive: true});
  return d;
}

const jpg = (page, path, clip) => page.screenshot({path, type: 'jpeg', quality: 92, clip, animations: 'disabled', caret: 'hide'});
const png = (page, path, opts = {}) => page.screenshot({path, ...opts, caret: 'hide'});

async function go(page, view, routeId, wait = 5000) {
  await page.evaluate(([v, r]) => window.__transit.go(v, r ?? undefined), [view, routeId ?? null]);
  await page.waitForTimeout(wait);
}

async function zoomMap(page, selector, x, y, steps, delta = -240) {
  const box = await page.locator(selector).first().boundingBox();
  await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(350);
  }
  await page.waitForTimeout(2500);
}

const shots = {
  async warm() {
    for (const feed of ['cta-bus', 'cta-rail']) {
      const {ctx, page} = await open({feed});
      await page.waitForTimeout(2500);
      if (await page.evaluate(() => window.__transit.pendingDates.length)) await page.evaluate(() => { window.__transit.analyze(); });
      await page.waitForTimeout(2000);
      await ready(page);
      await ctx.close();
    }
  },

  // The agency picker open on the Chicago Transit Alerts archive.
  async picker() {
    const {ctx, page} = await open();
    await ready(page);
    await page.waitForTimeout(2500);
    const d = folder('picker');
    await png(page, `${d}closed.png`);
    await page.locator('.agency button.trigger').first().click().catch(async () => {
      await page.getByRole('button', {name: /Chicago Transit Authority · Bus/}).first().click();
    });
    await page.waitForTimeout(2500);
    await png(page, `${d}open.png`);
    const row = page.getByRole('button', {name: /Chicago Transit Authority · Bus/}).last();
    await row.hover().catch(() => {});
    await page.waitForTimeout(400);
    await png(page, `${d}hover.png`);
    await ctx.close();
  },

  async datepicker() {
    const {ctx, page} = await open();
    await ready(page);
    await page.waitForTimeout(2000);
    const d = folder('datepicker');
    await page.getByRole('button', {name: /Nov 16/}).first().click();
    await page.waitForTimeout(1200);
    await png(page, `${d}open.png`);
    await ctx.close();
  },

  // A first visit: nothing cached, then the real analysis of five days.
  async analyze() {
    fs.rmSync(`${dir}.profile-fresh`, {recursive: true, force: true});
    const {ctx, page} = await open({profile: '.profile-fresh'});
    const d = folder('analyze');
    await page.waitForTimeout(2500);
    await jpg(page, `${d}pre.jpg`);
    const btn = page.getByRole('button', {name: /^Analyze \d+ days?$/}).first();
    await btn.hover();
    await page.waitForTimeout(300);
    await jpg(page, `${d}pre-hover.jpg`);
    const t0 = Date.now();
    await btn.click();
    const times = [];
    let i = 0;
    while (true) {
      const t = (Date.now() - t0) / 1000;
      const name = `f${String(i).padStart(4, '0')}.jpg`;
      await jpg(page, `${d}${name}`);
      times.push({name, t});
      i++;
      const done = await page.evaluate(() => !window.__transit.running && window.__transit.overview && window.__transit.routes.length > 0);
      if (done && times.filter(x => x.t > t - 100).length && t > 5) {
        // Hold a few frames after completion so the final render settles.
        for (let k = 0; k < 12; k++) {
          await page.waitForTimeout(400);
          const name2 = `f${String(i).padStart(4, '0')}.jpg`;
          await jpg(page, `${d}${name2}`);
          times.push({name: name2, t: (Date.now() - t0) / 1000});
          i++;
        }
        break;
      }
      if (t > 400) break;
      await page.waitForTimeout(150);
    }
    fs.writeFileSync(`${d}times.json`, JSON.stringify(times));
    console.log('analyze frames', i, 'seconds', times.at(-1).t);
    await ctx.close();
  },

  async overview() {
    const {ctx, page} = await open();
    await ready(page);
    await page.waitForTimeout(4000);
    const d = folder('overview');
    await png(page, `${d}top.png`);
    await png(page, `${d}full.png`, {fullPage: true});
    // Play the time control on the overview map.
    const hours = [];
    for (let h = 4; h <= 24; h++) {
      await page.evaluate(x => window.__transit.setMapHour(x), h);
      await page.waitForTimeout(900);
      await jpg(page, `${d}h${String(h).padStart(2, '0')}.jpg`);
      hours.push(h);
    }
    await ctx.close();
  },

  // Speed map, hour by hour, zoomed to the central city. Dark and light.
  async mapdark() { await mapHours('mapdark', 'dark', 'cta-bus'); },
  async maplight() { await mapHours('maplight', 'light', 'cta-bus'); },
  async raildark() { await mapHours('raildark', 'dark', 'cta-rail'); },

  async geojson() {
    for (const feed of ['cta-bus', 'cta-rail']) {
      const {ctx, page} = await open({feed, view: 'map'});
      await ready(page);
      await page.waitForTimeout(4000);
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', {name: /Download GeoJSON/}).click(),
      ]);
      fs.mkdirSync(`${OUT}geo`, {recursive: true});
      await download.saveAs(`${OUT}geo/${feed}.geojson`);
      console.log('saved', feed);
      await ctx.close();
    }
  },

  async hotspots() {
    const {ctx, page} = await open({view: 'hotspots'});
    await ready(page);
    await page.waitForTimeout(6000);
    const d = folder('hotspots');
    await png(page, `${d}top.png`);
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(1500);
    await png(page, `${d}scrolled.png`);
    // Select the top-ranked stretch.
    const first = page.locator('ol li button, [data-rank] button, ol button').first();
    if (await first.count()) {
      await first.click().catch(() => {});
      await page.waitForTimeout(3000);
      await png(page, `${d}selected.png`);
    }
    await ctx.close();
  },

  async routes() {
    const {ctx, page} = await open({view: 'routes'});
    await ready(page);
    await page.waitForTimeout(4000);
    const d = folder('routes');
    await png(page, `${d}top.png`);
    // A deterministic scroll recording.
    for (let i = 0; i < 90; i++) {
      await page.evaluate(y => window.scrollTo(0, y), Math.round(i * 14));
      await page.waitForTimeout(60);
      await jpg(page, `${d}s${String(i).padStart(3, '0')}.jpg`);
    }
    await ctx.close();
  },

  async route66() {
    const {ctx, page} = await open({view: 'route', extra: '&route=66'});
    await ready(page);
    await go(page, 'route', '66', 7000);
    const d = folder('route66');
    await png(page, `${d}top.png`);
    await png(page, `${d}full.png`, {fullPage: true});
    // Scroll recording down to the string line.
    const target = await page.getByRole('heading', {name: /Every trip on one day/i}).evaluate(el => el.getBoundingClientRect().top + window.scrollY - 70);
    const heat = await page.getByRole('heading', {name: /Where and when it slows/i}).evaluate(el => el.getBoundingClientRect().top + window.scrollY - 70);
    await page.evaluate(y => window.scrollTo(0, y), heat);
    await page.waitForTimeout(1500);
    await png(page, `${d}heat.png`);
    await page.evaluate(y => window.scrollTo(0, y), target);
    await page.waitForTimeout(2500);
    await png(page, `${d}stringline.png`);
    // Hover across the string line for a live tooltip.
    const canvas = page.locator('canvas').filter({visible: true});
    const n = await canvas.count();
    console.log('canvases', n);
    await ctx.close();
  },

  async reliability() {
    const {ctx, page} = await open({view: 'reliability'});
    await ready(page);
    await page.waitForTimeout(4000);
    const d = folder('reliability');
    await png(page, `${d}top.png`);
    await png(page, `${d}full.png`, {fullPage: true});
    await ctx.close();
  },

  async stops() {
    const {ctx, page} = await open({view: 'stops'});
    await ready(page);
    await page.waitForTimeout(6000);
    const d = folder('stops');
    await png(page, `${d}top.png`);
    await ctx.close();
  },

  async data() {
    const {ctx, page} = await open({view: 'data'});
    await ready(page);
    await page.waitForTimeout(4000);
    const d = folder('data');
    await png(page, `${d}top.png`);
    await png(page, `${d}full.png`, {fullPage: true});
    await ctx.close();
  },

  async rail() {
    const {ctx, page} = await open({feed: 'cta-rail'});
    await ready(page);
    await page.waitForTimeout(5000);
    const d = folder('rail');
    await png(page, `${d}overview.png`);
    await go(page, 'routes', null, 4000);
    await png(page, `${d}routes.png`);
    await go(page, 'route', 'Red', 7000);
    await png(page, `${d}red.png`);
    await png(page, `${d}red-full.png`, {fullPage: true});
    await ctx.close();
  },
};

async function mapHours(name, theme, feed) {
  const {ctx, page} = await open({feed, theme, view: 'map'});
  await ready(page);
  await page.waitForTimeout(6000);
  const d = folder(name);
  await png(page, `${d}wide.png`);
  // Zoom toward the Loop and near west side.
  const bus = feed === 'cta-bus';
  const zoom = [];
  const box = await page.locator('.maplibregl-canvas').first().boundingBox();
  // Downtown Chicago sits right of center on the default framing.
  const fx = bus ? 0.715 : 0.72, fy = bus ? 0.46 : 0.5;
  await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
  for (let i = 0; i < (bus ? 14 : 10); i++) {
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(700);
    const p = `${d}z${String(i).padStart(2, '0')}.jpg`;
    await jpg(page, p);
    zoom.push(p);
  }
  await page.waitForTimeout(3000);
  await png(page, `${d}zoomed.png`);
  for (let h = 4; h <= 24; h++) {
    await page.evaluate(x => window.__transit.setMapHour(x), h);
    await page.waitForTimeout(1600);
    await jpg(page, `${d}h${String(h).padStart(2, '0')}.jpg`);
  }
  await ctx.close();
}

for (const name of process.argv.slice(2)) {
  const t = Date.now();
  try {
    await shots[name]();
    console.log('done', name, ((Date.now() - t) / 1000).toFixed(1));
  } catch (error) {
    console.log('FAILED', name, error.message.split('\n')[0]);
  }
}
