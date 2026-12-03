# CTA launch video

A one-minute announcement of CTA bus and rail data in Transit Almanac, built from real footage of the live app at transitalmanac.app analyzing Chicago Transit Authority service for Monday to Friday, November 16 to 20, 2026.

Every figure on screen is the app's own output for those days: 9.9 mph operating speed, 58% on time at timepoints, 16,631 trips observed a day, 124 routes, 34% of streets under 8 mph at 4 PM, 3,460 vehicle hours lost a day, and so on. The opening and closing maps are drawn from the speed map's GeoJSON export.

The composition follows [DESIGN.md](../../DESIGN.md): warm paper and charcoal ink, copper only for "act here" and the progress line, Big Shoulders Display headings, ruled figure lists instead of cards, the speed-class ramp for any speed shown as color, and the dark theme for the two map scenes.

## Pipeline

Footage, intermediate files and renders are kept out of git (`footage/`, `out/`). From this folder:

```sh
node capture.mjs warm picker datepicker analyze overview mapdark raildark geojson hotspots routes route66 reliability
python3 prepare.py        # JPEG stills, network.json, time-control pointer positions
node rects.mjs            # optional: element positions used to aim cameras
python3 music.py          # out/music.wav, 60 s, synthesized with numpy
node render.mjs           # out/cta-launch-silent.mp4, 1920x1080 at 30 fps
ffmpeg -i out/cta-launch-silent.mp4 -i out/music.wav -af volume=-2.9dB -c:v copy -c:a aac -b:a 192k -shortest out/cta-launch.mp4
```

`node render.mjs --stills 12,19.5,42` writes single frames to `out/stills/` for review. Set `CHROME_PATH` to choose a browser and `PROXY` when outbound HTTPS needs one.

`comp.js` holds the whole timeline: scene timings, shots with camera keyframes (centre and zoom, in the app's CSS pixels), pointer paths and captions. `window.renderAt(t)` draws the frame at `t` seconds and is a pure function of time, so any frame can be rendered on its own.

## Timeline

| Time | Scene | Footage |
| --- | --- | --- |
| 0–4.6 | CTA has arrived | The bus network draws out from the Loop, then takes its 4 PM speeds |
| 4.6–12 | Pick CTA, pick your days, your browser does the rest | Agency picker, date picker, a first-visit analysis of five days |
| 12–19 | A week of CTA buses | Overview figures and the through-the-day charts |
| 19–28 | Every street, every hour | Dark speed map, zoomed in, dragged from 4 AM to 4 PM |
| 28–34 | Where buses lose the most time | Delay hotspots, then the top stretch selected |
| 34–44 | Every route, every trip | Route scorecard, Route 66 heatmap, the string-line diagram |
| 44–49 | On time? Evenly spaced? | Reliability figures and on-time by hour |
| 49–54.6 | And the 'L', too | Dark rail speed map, hour by hour |
| 54.6–60 | CTA bus & rail | All-day speed map and the address |
