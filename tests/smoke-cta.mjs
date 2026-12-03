// `node tests/smoke-cta.mjs` checks the deployed dashboard and public data.
// Set CTA_SMOKE_URL to check a different release against the same public sources.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {CHICAGO_POSITIONS} from '../src/engine/contracts.js';
import {CHICAGO_ARCHIVE_ID, CHICAGO_FEEDS} from '../src/engine/chicago.ts';

const base = process.env.CTA_SMOKE_URL || 'https://transitalmanac.app/';
const busDate = process.env.CTA_SMOKE_BUS_DATE || '2026-11-20';
const railDate = '2026-11-05'; // Published reduced polling and a full outage.

async function analyze(browser, mode, date) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const failures = [];
    const errors = [];
    const fetched = [];
    page.on('pageerror', error => errors.push(error.message));
    context.on('requestfailed', request => failures.push(`${request.url()} ${request.failure()?.errorText ?? ''}`));
    context.on('request', request => {
      if (request.url().startsWith(`${CHICAGO_POSITIONS}${mode}/`)) fetched.push(request.url());
    });
    const url = new URL(base);
    const feed = CHICAGO_FEEDS[mode];
    const day = Number(date.replaceAll('-', ''));
    url.search = new URLSearchParams({source: CHICAGO_ARCHIVE_ID, feed, from: date, to: date, view: 'data'}).toString();
    await page.goto(url.href);
    await page.waitForFunction(() => ['ready', 'failed'].includes(window.__transit?.boot.step), null, {timeout: 75000});
    const boot = await page.evaluate(() => {
      const {boot, dates, feedKey, sourceId} = window.__transit;
      return {step: boot.step, error: boot.failure?.message, dates: Array.from(dates), feedKey, sourceId};
    });
    assert.equal(boot.step, 'ready', JSON.stringify({boot, failures, errors}));
    assert.deepEqual(boot.dates, [day]);
    assert.equal(boot.feedKey, feed);
    assert.equal(boot.sourceId, CHICAGO_ARCHIVE_ID);
    assert.deepEqual(fetched, [], 'selection alone makes no position downloads');

    const started = performance.now();
    await page.getByRole('button', {name: /^Analyze 1 day$/}).first().click();
    await page.waitForFunction(() => {
      const app = window.__transit;
      return !app.running && (app.error || app.overview && app.quality && app.routes.length);
    }, null, {timeout: 240000});
    const summary = await page.evaluate(dateNumber => {
      const {overview, quality, routes, error, reads, days, scaleMode} = window.__transit;
      const row = overview?.days[0];
      return {
        error: error?.message ?? error, method: row?.method, match: row?.trip_match,
        speed: overview?.speed, scheduled: overview?.trips_scheduled_per_day, observed: overview?.trips_observed_per_day,
        timepoints: overview?.on_time.total, headways: overview?.headways?.count ?? 0, scaleMode,
        routes: routes.map(route => ({id: route.id, name: route.long_name, mode: route.mode})),
        metric: quality?.metric_version, outsideSeconds: quality?.days[0]?.quality?.seconds_layover,
        warnings: Array.from(quality?.days[0]?.warnings ?? []), partial: days[dateNumber]?.partial,
        reads: reads.map(read => ({date: read.date, rows: read.rows, status: read.status, url: read.url})),
      };
    }, day);
    assert.equal(summary.error, null, JSON.stringify({summary, failures, errors}));
    assert.ok(summary.speed > 0);
    assert.ok(summary.metric >= 5, "passenger-boundary engine is deployed");
    assert.ok(summary.reads.some(read => read.rows > 0 && read.url?.startsWith(`${CHICAGO_POSITIONS}${mode}/`)));
    assert.ok(fetched.length > 0, 'analysis downloads real position data from the publisher');
    assert.deepEqual(errors, [], 'no uncaught browser errors');
    await page.getByRole('heading', {name: 'Data & methods'}).waitFor();
    await page.getByRole('link', {name: 'Chicago Transit Alerts', exact: true}).first().waitFor();
    await page.locator(`[data-methods] [data-method="${summary.method}"]`).waitFor();
    await page.getByRole('columnheader', {name: 'Local file date'}).waitFor();
    await page.getByText(/Downloaded and verified .* of position files/).waitFor();

    if (mode === 'bus') {
      assert.match(summary.method, /^schedule_inferred(?:_later)?$/);
      assert.ok(summary.match > 0.8, `expected at least 80% of bus reports to match, got ${summary.match}`);
      assert.ok(summary.scheduled > 10000 && summary.observed > 10000, JSON.stringify(summary));
      assert.ok(summary.timepoints > 10000 && summary.headways > 1000, 'departure reliability and frequent-service headways are measured');
      assert.ok(summary.routes.length > 100);
      if (date === '2026-11-20') {
        assert.ok(summary.outsideSeconds > 0, 'exterior terminal intervals were identified');
        for (const [route, scheduled] of [['85', 122], ['94', 85]]) {
          await page.evaluate(id => window.__transit.go('route', id), route);
          await page.locator('select').filter({has: page.locator(`option:checked[value="${route}"]`)}).first().waitFor();
          const buttons = page.getByRole('group', {name: 'Direction'}).getByRole('button');
          await buttons.nth(1).waitFor();
          for (const button of await buttons.all()) {
            await button.click();
            const reads = page.locator('[data-direction-coverage]');
            await reads.filter({hasText: `of ${scheduled} scheduled trips`}).waitFor();
            const coverage = await reads.innerText();
            const observed = Number(coverage.match(/^([\d,]+)/)?.[1].replaceAll(',', ''));
            assert.ok(observed / scheduled > 0.8, `Route ${route} ${await button.textContent()}: ${coverage}`);
            console.log(`Route ${route} ${await button.textContent()}: ${coverage}`);
          }
        }
      }
    } else {
      assert.equal(summary.method, 'gps_no_trip_ids');
      assert.equal(summary.match, null);
      assert.equal(summary.scheduled, 0);
      assert.equal(summary.timepoints, 0);
      assert.equal(summary.headways, 0);
      assert.equal(summary.scaleMode, 'Rail');
      assert.equal(summary.partial, true);
      assert.ok(summary.routes.length >= 7 && summary.routes.every(route => route.mode === 'Rail'));
      assert.equal(summary.routes.find(route => route.id === 'Red')?.name, 'Red Line');
      await page.getByText(/· route labels/, {exact: false}).waitFor();
      await page.getByText(/Chicago Transit Alerts.*no polls recorded/i).first().waitFor();
      await page.getByText(/Chicago Transit Alerts.*reduced polling/i).first().waitFor();
      await page.evaluate(() => window.__transit.go('routes'));
      await page.getByRole('heading', {name: 'Route scorecard'}).waitFor();
      await page.getByText('Red Line', {exact: true}).first().waitFor();
    }
    console.log(`${mode} ${date} in ${((performance.now() - started) / 1000).toFixed(1)}s`, {
      method: summary.method, match: summary.match, mph: +(summary.speed * 2.23694).toFixed(2),
      scheduled: summary.scheduled, observed: summary.observed, timepoints: summary.timepoints,
      headways: summary.headways, routes: summary.routes.length, partial: summary.partial, reads: summary.reads,
    });
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch({
  headless: true, executablePath: process.env.CHROME_PATH || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
try {
  await analyze(browser, 'bus', busDate);
  await analyze(browser, 'train', railDate);
} finally {
  await browser.close();
}
