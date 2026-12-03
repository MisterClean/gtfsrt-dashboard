// Render map.html to out/agency-map.png.
//   node render.mjs            2x (5120 x 2880)
//   node render.mjs --scale 1  1x, for a quick look
import {chromium} from '../../node_modules/playwright/index.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, '../..');
const args = process.argv.slice(2);
const scale = Number(args[args.indexOf('--scale') + 1] || 0) || 2;
const out = path.join(here, 'out', scale === 2 ? 'agency-map.png' : `agency-map@${scale}x.png`);

const types = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2'};
const server = http.createServer((req, res) => {
  const file = path.join(repo, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(repo) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {'content-type': types[path.extname(file)] ?? 'application/octet-stream'});
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

const browser = await chromium.launch({executablePath: process.env.CHROME_PATH || undefined, args: ['--force-color-profile=srgb', '--font-render-hinting=none']});
const page = await browser.newPage({viewport: {width: 2560, height: 1440}, deviceScaleFactor: scale});
page.on('console', msg => console.log(`console.${msg.type()}:`, msg.text()));
page.on('pageerror', error => console.log('pageerror:', error.message));
if (process.env.DEBUG_LABEL) await page.addInitScript(id => { window.DEBUG_LABEL = id; }, process.env.DEBUG_LABEL);
await page.goto(`http://127.0.0.1:${server.address().port}/promo/agency-map/map.html`);
await page.waitForFunction(() => window.mapReady || document.body.dataset.error, null, {timeout: 120000});
const error = await page.evaluate(() => document.body.dataset.error);
if (error) throw new Error(error);
console.log(JSON.stringify(await page.evaluate(() => window.mapStats)));
fs.mkdirSync(path.dirname(out), {recursive: true});
await page.locator('#plate').screenshot({path: out});
console.log('wrote', out);
await browser.close();
server.close();
