// Render the composition frame by frame.
//   node render.mjs --stills 0.5,3.2,10     PNG stills into out/stills/
//   node render.mjs                          out/cta-launch-silent.mp4 (1920x1080, 30 fps)
//   node render.mjs --from 12 --to 19        render part of the timeline
import {chromium} from '../../node_modules/playwright/index.mjs';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, '../..');
const args = process.argv.slice(2);
const opt = name => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const FPS = 30;
const DURATION = 60;

const types = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.woff2': 'font/woff2'};
const server = http.createServer((req, res) => {
  const file = path.join(repo, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(repo) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {'content-type': types[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'max-age=3600'});
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/promo/cta-launch/index.html`;

const browser = await chromium.launch({executablePath: process.env.CHROME_PATH || undefined, args: ['--force-color-profile=srgb', '--font-render-hinting=none']});
const page = await browser.newPage({viewport: {width: 1920, height: 1080}, deviceScaleFactor: 1});
page.on('console', msg => { if (msg.type() === 'error') console.log('console:', msg.text()); });
page.on('pageerror', error => console.log('pageerror:', error.message));
await page.goto(base);
await page.waitForFunction(() => window.compReady || document.body.dataset.error, null, {timeout: 120000});
const error = await page.evaluate(() => document.body.dataset.error);
if (error) throw new Error(error);

const stage = page.locator('#stage');
const stills = opt('stills');
if (stills) {
  const dir = path.join(here, 'out', 'stills');
  fs.mkdirSync(dir, {recursive: true});
  for (const t of stills.split(',').map(Number)) {
    await page.evaluate(x => window.renderAt(x), t);
    await stage.screenshot({path: path.join(dir, `t${t.toFixed(2).padStart(5, '0')}.png`)});
  }
  console.log('stills', stills);
} else {
  const from = Number(opt('from') ?? 0);
  const to = Number(opt('to') ?? DURATION);
  const out = opt('out') ?? path.join(here, 'out', from === 0 && to === DURATION ? 'cta-launch-silent.mp4' : `part-${from}-${to}.mp4`);
  fs.mkdirSync(path.dirname(out), {recursive: true});
  const ffmpeg = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'png', '-i', '-',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '15', '-pix_fmt', 'yuv420p', '-tune', 'animation', '-movflags', '+faststart', out], {stdio: ['pipe', 'inherit', 'inherit']});
  const first = Math.round(from * FPS), last = Math.round(to * FPS);
  const started = Date.now();
  for (let f = first; f < last; f++) {
    await page.evaluate(x => window.renderAt(x), f / FPS);
    const png = await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: 1920, height: 1080}});
    if (!ffmpeg.stdin.write(png)) await new Promise(resolve => ffmpeg.stdin.once('drain', resolve));
    if (f % 150 === 0) console.log(`frame ${f} (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  }
  ffmpeg.stdin.end();
  await new Promise(resolve => ffmpeg.on('close', resolve));
  console.log('wrote', out, `${((Date.now() - started) / 1000).toFixed(0)}s`);
}
await browser.close();
server.close();
