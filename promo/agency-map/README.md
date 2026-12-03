# Agency map

A static plate of every transit agency Transit Almanac can analyze: 43 agencies, 46 vehicle-position feeds, from the three archives the app reads (the Transit Almanac archive, gtfsrt.io and Chicago Transit Alerts).

Each agency is drawn from its own data. The shading is every stop in its newest archived GTFS schedule, and the dot sits at its busiest cluster of stops (four agencies get a hand-placed dot, listed in `ANCHORS` in `map.js`). Akron METRO and Riverside Transit Agency have no archived schedule, so their stops come from the agencies' published GTFS. Detroit's published GTFS refuses automated downloads, so its shading is one day of its own archived vehicle positions, kept to places reported six or more times. Colour says which archive an agency's vehicle positions come from. A hollow dot marks an archive that has stopped updating (Broward County Transit).

The plate follows [DESIGN.md](../../DESIGN.md): paper and ink, Big Shoulders Display for headings and the system face for everything else, ruled figures, flat surfaces, and copper only on the address. The archive colours are the app's first, second and fourth series colours (blue, orange, green), chosen because they stay distinct in pairs for colour-blind readers, which blue and purple don't.

## Places that sit close together

- **Insets.** Four magnified insets (Northern California, Southern California, Great Lakes and Ohio Valley, Northeast) carry the dense clusters. Their outlines are drawn on the main map, bent as the projection bends a box of latitude and longitude.
- **Dots that still collide** are pushed apart, with a tether back to the true spot when they move further than their own radius.
- **Labels** are placed by search: each label tries 84 positions around its dot (12 directions, 7 distances), and the cost of each counts overlaps with other labels and dots, leader lines crossing labels, dots or each other, labels covering painted stops, and any label that sits nearer to another agency's dot than to its own. A greedy pass is followed by seeded simulated annealing so labels can trade places. A label moved off its dot gets a leader line.
- **Context names** (lakes, oceans, states) are placed last, only where they collide with nothing and cover no stops.

## Make it

From this folder:

```sh
npm install                 # d3-geo, topojson-client, us-atlas
python3 prepare.py          # data/agencies.json (needs pyarrow and numpy)
node render.mjs             # out/agency-map.png, 5120 x 2880
node render.mjs --scale 1   # out/agency-map@1x.png, 2560 x 1440
```

`prepare.py` reads the archives' inventories and schedule catalogs, so a later run picks up agencies added since. Labels for a new agency go in `LABELS` in `map.js`; the page refuses to draw if one is missing. Downloads are cached in `data/raw/`. Set `CHROME_PATH` to choose a browser. `DEBUG_LABEL=<agency id> node render.mjs` logs the cheapest label positions for one agency and what each one costs.
