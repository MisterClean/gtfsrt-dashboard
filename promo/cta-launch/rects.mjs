// Dump bounding boxes of key elements in each captured view, in CSS pixels of the
// 1600x900 viewport, so cameras and the composited pointer land on real UI.
import {chromium} from '../../node_modules/playwright/index.mjs';
import fs from 'node:fs';

const dir = new URL('.', import.meta.url).pathname;
const ctx = await chromium.launchPersistentContext(`${dir}footage/.profile`, {
  headless: true, executablePath: process.env.CHROME_PATH || undefined,
  proxy: process.env.PROXY ? {server: process.env.PROXY} : undefined, viewport: {width: 1600, height: 900},
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = ctx.pages()[0];
const out = {};
const rect = async (key, locator) => {
  const box = await locator.first().boundingBox().catch(() => null);
  out[key] = box && Object.fromEntries(Object.entries(box).map(([k, v]) => [k, Math.round(v)]));
};
const load = async (feed, view, extra = '') => {
  await page.goto(`https://transitalmanac.app/?source=chicago-transit-alerts&feed=${feed}&from=2026-11-16&to=2026-11-20&view=${view}${extra}`);
  await page.waitForFunction(() => window.__transit?.boot.step === 'ready', null, {timeout: 90000});
};
const ready = () => page.waitForFunction(() => window.__transit.overview && window.__transit.routes.length && !window.__transit.running, null, {timeout: 300000});

// First visit: nothing cached here, so the landing state shows.
await load('cta-bus', 'overview');
await page.waitForTimeout(2500);
await rect('analyzeTop', page.getByRole('button', {name: /^Analyze 5 days$/}).first());
await rect('analyzeBody', page.getByRole('button', {name: /^Analyze 5 days$/}).nth(1));
await page.evaluate(() => window.__transit.analyze());
await ready();
await page.waitForTimeout(3000);
await rect('pickerTrigger', page.locator('.agency button.trigger'));
await rect('dateTrigger', page.getByRole('button', {name: /Nov 16/}));
await rect('figures', page.locator('main dl').first());
await rect('overviewMap', page.locator('.maplibregl-canvas'));
await rect('lead', page.locator('main p').first());
await page.locator('.agency button.trigger').click();
await page.waitForTimeout(1500);
await rect('pickerPanel', page.locator('.agency .panel'));
await rect('busRow', page.getByRole('button', {name: /Chicago Transit Authority · Bus/}).last());
await rect('railRow', page.getByRole('button', {name: /Chicago Transit Authority · Rail/}).last());
await page.keyboard.press('Escape');
await page.getByRole('button', {name: /Nov 16/}).first().click();
await page.waitForTimeout(800);
await rect('datePanel', page.getByRole('dialog', {name: 'Choose service days'}));
await rect('day16', page.getByRole('button', {name: /Monday, November 16/}));
await rect('day20', page.getByRole('button', {name: /Friday, November 20/}));
await page.keyboard.press('Escape');

await page.evaluate(() => window.__transit.go('map'));
await page.waitForTimeout(3000);
await rect('mapCanvas', page.locator('.maplibregl-canvas'));
await rect('mapAside', page.locator('main aside').first());
await page.evaluate(() => window.__transit.go('hotspots'));
await page.waitForTimeout(4000);
await rect('hotFigures', page.locator('main dl').first());
await rect('hotMap', page.locator('.maplibregl-canvas'));
await rect('hotList', page.locator('main ol').first());
await page.evaluate(() => window.__transit.go('route', '66'));
await page.waitForTimeout(5000);
await rect('routeTitle', page.locator('main h1').first());
await rect('routeFigures', page.locator('main dl').first());
await page.evaluate(() => window.__transit.go('reliability'));
await page.waitForTimeout(3000);
await rect('relFigures', page.locator('main dl').first());
await rect('relFigures2', page.locator('main dl').nth(1));
await rect('relHeading', page.getByRole('heading', {name: /Keeping to the schedule/i}));
fs.writeFileSync(`${dir}footage/rects.json`, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
await ctx.close();
