<script lang="ts" module>
  export type ColorBy = 'status' | 'speed' | 'route';
</script>

<script lang="ts">
  // Every vehicle on the road at the replay's moment, with a fading trail behind it.
  // Geometry is rebuilt each frame from the model, so playing, scrubbing and
  // recoloring never wait on anything.
  import {LngLatBounds, Map as MapLibre, NavigationControl, ScaleControl, setWorkerUrl} from 'maplibre-gl';
  import 'maplibre-gl/dist/maplibre-gl.css';
  import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
  import type {GeoJSONSource} from 'maplibre-gl';
  import type {Mode} from '../engine/types';
  import {deviation, speedWithUnit, type Units} from '../lib/format';
  import type {Playback} from '../lib/playback.svelte';
  import {EARLY, LATE, NO_REPORTS, ReplayModel, latOf, lonOf, mercatorX, mercatorY, statusOf, type Position} from '../lib/replay';
  import {breaksMps, classColors, classOf} from '../lib/speed-scale';
  import {app} from '../lib/state.svelte';
  import {tooltip} from '../lib/tooltip.svelte';
  import {labelLayers, mapStyle} from './style';
  import {DOT, GLOW, RING, VehicleLayer, parseColor, type Frame, type Rgba} from './vehicle-layer';

  setWorkerUrl(workerUrl);

  interface Props {
    model: ReplayModel | null;
    playback: Playback;
    colorBy: ColorBy;
    /** Index into the model's routes, or -1 for every route. */
    route: number;
    /** The trip being followed, if any. */
    focus: number | null;
    follow: boolean;
    earlyS: number;
    lateS: number;
    mode: Mode;
    units: Units;
    height?: string;
    onpick: (trip: number) => void;
    onunfollow: () => void;
  }
  let {model, playback, colorBy, route, focus, follow, earlyS, lateS, mode, units, height = '560px', onpick, onunfollow}: Props = $props();

  let container = $state<HTMLDivElement>();
  let map: MapLibre | undefined;
  let layer: VehicleLayer | undefined;
  let loaded = $state(false);
  let unavailable = $state(false);
  let tilesFailed = $state(false);
  let framed = false;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Colors read from the theme when the map is built.
  let palette = {
    status: [] as Rgba[], speed: [] as Rgba[], route: [] as Rgba[], ink: [0, 0, 0, 255] as Rgba,
    paper: [255, 255, 255, 255] as Rgba, scheduled: [128, 128, 128, 255] as Rgba, dark: false,
  };
  function readPalette() {
    const style = getComputedStyle(document.documentElement);
    const css = (name: string) => style.getPropertyValue(name).trim();
    palette = {
      status: ['--purple', '--blue', '--orange', '--faint'].map(name => parseColor(css(name))),
      speed: classColors().map(color => parseColor(color)),
      route: (model?.data.routes ?? []).map(r => (/^[0-9a-f]{6}$/i.test(r.color) ? parseColor(`#${r.color}`) : parseColor(css('--ink')))),
      ink: parseColor(css('--ink')),
      paper: parseColor(css('--paper')),
      scheduled: parseColor(css('--gray-series')),
      dark: app.darkActive,
    };
  }

  const withAlpha = (color: Rgba, alpha: number): Rgba => [color[0], color[1], color[2], Math.round(Math.max(0, Math.min(1, alpha)) * color[3])];

  function dotFill(color: Rgba, gap: boolean): Rgba {
    if (palette.dark || gap) return color;
    const [r, g, b, a] = color;
    const [paperR, paperG, paperB] = palette.paper;
    const paperMix = 0.16;
    return [
      Math.round(r + (paperR - r) * paperMix),
      Math.round(g + (paperG - g) * paperMix),
      Math.round(b + (paperB - b) * paperMix),
      a,
    ];
  }

  /** Seconds of service time a trail covers. Faster playback draws longer streaks. */
  const trailSeconds = () => Math.max(120, Math.min(1200, playback.rate * 3.5));

  function headSize(zoom: number) {
    if (zoom <= 10) return 5.5;
    if (zoom >= 16) return 14;
    return 5.5 + ((zoom - 10) / 6) * 8.5;
  }

  // ---- Drawing --------------------------------------------------------------

  /** Heads drawn last frame, for picking: trip, mercator x, mercator y. */
  let heads: number[] = [];
  let hovered = $state<number | null>(null);
  let running: number[] = [];
  const position = {} as Position;

  function colorFor(trip: number, deviationS: number, gap: boolean, speedMps: number): Rgba {
    if (!model) return palette.ink;
    if (colorBy === 'route') return palette.route[model.data.patterns[model.data.trips[trip].pattern].route] ?? palette.ink;
    if (colorBy === 'speed') return gap ? palette.status[NO_REPORTS] : palette.speed[classOf(speedMps, breaksMps(mode))] ?? palette.ink;
    return palette.status[statusOf(deviationS, gap, earlyS, lateS)];
  }

  function build(frame: Frame) {
    if (!model || !map) return;
    const now = playback.now;
    const zoom = map.getZoom();
    const size = headSize(zoom);
    const length = trailSeconds();
    const dark = palette.dark;
    const trailAlpha = dark ? 0.75 : 0.62;
    const {data} = model;
    running = model.running(now, running);
    const marks: {trip: number; x: number; y: number; color: Rgba; gap: boolean}[] = [];
    for (const trip of running) {
      if (route >= 0 && data.patterns[data.trips[trip].pattern].route !== route) continue;
      if (!model.at(trip, now, position)) continue;
      const dim = focus !== null && trip !== focus ? 0.22 : 1;
      const path = model.path(trip);
      model.trail(trip, now, length, (x, y, time, vertex) => {
        const fresh = Math.max(0, 1 - (now - time) / length);
        const deviationS = path.t[vertex] - path.due[vertex];
        const color = colorFor(trip, deviationS, path.gap[Math.min(vertex + 1, path.gap.length - 1)] === 1, model!.linkSpeed(path, vertex));
        frame.linePoint(x, y, 1 + 3 * fresh, withAlpha(color, trailAlpha * fresh ** 1.3 * dim));
      });
      frame.endLine();
      marks.push({trip, x: position.x, y: position.y, color: withAlpha(colorFor(trip, position.deviation, position.gap, position.speed), dim), gap: position.gap});
    }

    // The followed trip: how far it is from where the schedule had it, as a stretch of route.
    let ghost: {x: number; y: number} | null = null;
    if (focus !== null && focus < data.trips.length) {
      const pattern = data.trips[focus].pattern;
      const scheduled = model.scheduledAt(focus, now);
      const here = model.at(focus, now, position);
      if (here && Math.abs(scheduled.s - here.s) > 5) {
        const color = palette.status[statusOf(here.deviation, false, earlyS, lateS)];
        for (const [x, y] of model.stretch(pattern, scheduled.s, here.s)) frame.linePoint(x, y, size * 0.9, withAlpha(color, 0.38));
        frame.endLine();
      }
      if (now >= data.trips[focus].sched_start - 600 && now <= data.trips[focus].sched_end + 600) ghost = scheduled;
      if (!here) {
        // Before or after its run, the vehicle waits at the end it is nearest.
        const path = model.path(focus);
        const end = now < model.starts[focus] ? 0 : path.x.length - 1;
        marks.push({trip: focus, x: path.x[end], y: path.y[end], color: palette.ink, gap: true});
      }
    }

    heads = [];
    // A subtle halo helps each vehicle stand out from the map.
    const glowAlpha = dark ? 0.275 : 0.1;
    for (const mark of marks) {
      const color = withAlpha(mark.color, glowAlpha * (mark.color[3] / 255));
      frame.point(mark.x, mark.y, size * (dark ? 4.2 : 3), GLOW, color);
    }
    const dotSize = dark ? size : Math.max(size, 7);
    let focused: (typeof marks)[number] | undefined;
    for (const mark of marks) {
      heads.push(mark.trip, mark.x, mark.y);
      if (mark.trip === focus) {
        focused = mark;
        continue;
      }
      const grow = mark.trip === hovered ? 1.45 : 1;
      frame.point(mark.x, mark.y, dotSize * grow, mark.gap ? RING : DOT, dotFill(mark.color, mark.gap));
    }
    if (ghost) frame.point(ghost.x, ghost.y, size * 1.7, RING, palette.scheduled);
    if (focused) {
      const pulse = playback.playing && !reduceMotion ? (performance.now() % 1600) / 1600 : 0.35;
      frame.point(focused.x, focused.y, size * (2.4 + 2.2 * pulse), RING, withAlpha(focused.color, 0.9 * (1 - pulse)));
      frame.point(focused.x, focused.y, size * 1.9, focused.gap ? RING : DOT, dotFill(focused.color, focused.gap));
    }
  }

  // ---- Camera -----------------------------------------------------------------

  let targetZoom: number | null = null;

  function focusPoint(): [number, number] | null {
    if (!model || focus === null || focus >= model.tripCount) return null;
    const here = model.at(focus, playback.now, position);
    if (here) return [lonOf(here.x), latOf(here.y)];
    const path = model.path(focus);
    const end = playback.now < model.starts[focus] ? 0 : path.x.length - 1;
    return [lonOf(path.x[end]), latOf(path.y[end])];
  }

  /**
   * The zoom for following a trip: close enough to read the street, far enough to keep
   * where the schedule had the vehicle in view, with the vehicle in the middle.
   */
  function followZoom() {
    if (!map) return 14.25;
    const closest = Math.max(map.getZoom(), 14.25);
    if (!model || focus === null || focus >= model.tripCount) return closest;
    const here = model.at(focus, playback.now, position);
    if (!here) return closest;
    const ghost = model.scheduledAt(focus, playback.now);
    const dx = Math.abs(ghost.x - here.x);
    const dy = Math.abs(ghost.y - here.y);
    const camera = map.cameraForBounds(
      [[lonOf(here.x - dx), latOf(here.y + dy)], [lonOf(here.x + dx), latOf(here.y - dy)]],
      {padding: 56},
    );
    return Math.max(11.5, Math.min(closest, camera?.zoom ?? closest));
  }

  function track(seconds: number) {
    if (!map || !follow) return;
    const target = focusPoint();
    if (!target) return;
    if (seconds <= 0 || reduceMotion) {
      map.jumpTo({center: target, ...(targetZoom === null ? {} : {zoom: targetZoom})});
      targetZoom = null;
      return;
    }
    const center = map.getCenter();
    const k = 1 - Math.exp(-seconds * 5);
    const zoom = map.getZoom();
    let nextZoom = zoom;
    if (targetZoom !== null) {
      nextZoom = zoom + (targetZoom - zoom) * k;
      if (Math.abs(targetZoom - nextZoom) < 0.01) targetZoom = null;
    }
    map.jumpTo({center: [center.lng + (target[0] - center.lng) * k, center.lat + (target[1] - center.lat) * k], zoom: nextZoom});
  }

  function frameNetwork(duration: number) {
    if (!map || !model) return;
    const points = model.data.patterns.flatMap(p => p.path);
    if (!points.length) return;
    // The middle of the network, so a few long outlying lines don't shrink the rest.
    const lons = points.map(p => p[0]).sort((a, b) => a - b);
    const lats = points.map(p => p[1]).sort((a, b) => a - b);
    const at = (values: number[], share: number) => values[Math.min(values.length - 1, Math.floor(values.length * share))];
    const bounds = new LngLatBounds([at(lons, 0.01), at(lats, 0.01)], [at(lons, 0.99), at(lats, 0.99)]);
    map.fitBounds(bounds, {padding: 28, duration, maxZoom: 14});
  }

  // ---- Map ----------------------------------------------------------------------

  function networkData(): any {
    if (!model) return {type: 'FeatureCollection', features: []};
    const {routes, patterns} = model.data;
    return {
      type: 'FeatureCollection',
      features: patterns.map((p, i) => ({
        type: 'Feature', id: i,
        properties: {route: p.route, color: /^[0-9a-f]{6}$/i.test(routes[p.route]?.color ?? '') ? `#${routes[p.route].color}` : null},
        geometry: {type: 'LineString', coordinates: p.path},
      })),
    };
  }

  function focusData(): {line: any; stops: any} {
    const empty = {type: 'FeatureCollection', features: []};
    if (!model || focus === null || focus >= model.tripCount) return {line: empty, stops: empty};
    const {data} = model;
    const pattern = data.trips[focus].pattern;
    const meta = data.patterns[pattern];
    const passed = new Map<number, number>();
    for (let k = data.offsets[focus]; k < data.offsets[focus + 1]; k += 1) {
      if (data.observed[k] <= playback.now) passed.set(data.stop[k], data.observed[k] - data.scheduled[k]);
    }
    const stops = meta.stops.map((stop, index) => {
      const [x, y] = model!.stopPoint(pattern, index);
      const late = passed.get(index);
      return {
        type: 'Feature', properties: {status: late === undefined ? 'ahead' : ['early', 'on', 'late'][statusOf(late, false, earlyS, lateS)], name: data.stops[stop].name},
        geometry: {type: 'Point', coordinates: [lonOf(x), latOf(y)]},
      };
    });
    return {
      line: {type: 'FeatureCollection', features: [{type: 'Feature', properties: {}, geometry: {type: 'LineString', coordinates: meta.path}}]},
      stops: {type: 'FeatureCollection', features: stops},
    };
  }

  let passedCount = -1;
  function refreshFocus(force = false) {
    if (!map || !loaded || !model) return;
    let count = 0;
    if (focus !== null && focus < model.tripCount) {
      for (let k = model.data.offsets[focus]; k < model.data.offsets[focus + 1]; k += 1) if (model.data.observed[k] <= playback.now) count += 1;
    }
    if (!force && count === passedCount) return;
    passedCount = count;
    const {line, stops} = focusData();
    (map.getSource('focus-line') as GeoJSONSource | undefined)?.setData(line);
    (map.getSource('focus-stops') as GeoJSONSource | undefined)?.setData(stops);
  }

  function networkColor() {
    const style = getComputedStyle(document.documentElement);
    const quiet = style.getPropertyValue('--rule-strong').trim();
    return colorBy === 'route' ? ['coalesce', ['get', 'color'], quiet] : quiet;
  }

  const networkOpacity = () => (colorBy === 'route' ? (app.darkActive ? 0.3 : 0.2) : app.darkActive ? 0.7 : 0.9);

  function addLayers() {
    if (!map || !model) return;
    readPalette();
    const style = getComputedStyle(document.documentElement);
    const css = (name: string) => style.getPropertyValue(name).trim();
    map.addSource('network', {type: 'geojson', data: networkData(), tolerance: 0.4});
    map.addSource('focus-line', {type: 'geojson', data: {type: 'FeatureCollection', features: []}});
    map.addSource('focus-stops', {type: 'geojson', data: {type: 'FeatureCollection', features: []}});
    map.addLayer({
      id: 'network', type: 'line', source: 'network',
      layout: {'line-cap': 'round', 'line-join': 'round'},
      paint: {
        'line-color': networkColor() as any,
        'line-opacity': networkOpacity(),
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.6, 13, 1.4, 17, 3.5] as any,
      },
    });
    map.addLayer({
      id: 'focus-casing', type: 'line', source: 'focus-line',
      layout: {'line-cap': 'round', 'line-join': 'round'},
      paint: {'line-color': css('--paper'), 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 5, 16, 10] as any},
    });
    map.addLayer({
      id: 'focus-line', type: 'line', source: 'focus-line',
      layout: {'line-cap': 'round', 'line-join': 'round'},
      paint: {'line-color': css('--ink'), 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.6, 16, 4] as any},
    });
    map.addLayer({
      id: 'focus-stops', type: 'circle', source: 'focus-stops',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 2.2, 14, 3.6, 17, 6] as any,
        'circle-color': ['match', ['get', 'status'], 'early', css('--purple'), 'on', css('--blue'), 'late', css('--orange'), css('--paper')] as any,
        'circle-stroke-color': css('--ink'),
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 11, 1, 16, 1.6] as any,
      },
    });
    // Positions are drawn relative to the start of the first route line, close to everything on screen.
    const [lon, lat] = model.data.patterns[0]?.path[0] ?? [0, 0];
    layer = new VehicleLayer('vehicles', [mercatorX(lon), mercatorY(lat)], {
      build,
      additive: () => palette.dark,
      outline: () => palette.dark ? palette.paper : withAlpha(palette.ink, 0.62),
    });
    map.addLayer(layer);
    if (app.basemap) {
      for (const label of labelLayers(app.darkActive)) map.addLayer(label);
    }
    refreshFocus(true);
    if (!framed) {
      framed = true;
      if (focus !== null && follow) {
        targetZoom = followZoom();
        track(0);
      } else frameNetwork(0);
    }
  }

  function pick(point: {x: number; y: number}) {
    if (!map) return null;
    let best: number | null = null;
    let bestDistance = 14 * 14;
    for (let i = 0; i < heads.length; i += 3) {
      const screen = map.project([lonOf(heads[i + 1]), latOf(heads[i + 2])]);
      const d = (screen.x - point.x) ** 2 + (screen.y - point.y) ** 2;
      if (d < bestDistance) {
        bestDistance = d;
        best = heads[i];
      }
    }
    return best;
  }

  function describe(trip: number) {
    if (!model) return [];
    const {data} = model;
    const info = data.trips[trip];
    const pattern = data.patterns[info.pattern];
    const routeMeta = data.routes[pattern.route];
    const here = model.at(trip, playback.now, {} as Position);
    const late = here ? here.deviation : null;
    const status = here ? statusOf(here.deviation, here.gap, earlyS, lateS) : null;
    return [
      {title: `${routeMeta.label}${pattern.headsign ? ` to ${pattern.headsign}` : ''}`},
      ...(here && !here.gap ? [{label: status === LATE ? 'Late' : status === EARLY ? 'Early' : 'On time', value: deviation(late)}] : []),
      ...(here?.gap ? [{note: 'No positions reported on this stretch'}] : []),
      ...(here ? [{label: 'Speed', value: speedWithUnit(here.speed, units)}] : []),
      {label: 'Vehicle', value: info.vehicle || '—'},
      {note: trip === focus ? 'Following this trip' : 'Select to follow this trip'},
    ];
  }

  $effect(() => {
    if (!container) return;
    const dark = app.darkActive;
    const basemap = app.basemap;
    let instance: MapLibre;
    try {
      instance = new MapLibre({
        container,
        style: mapStyle(dark, basemap),
        center: [-89.4, 43.07],
        zoom: 11,
        attributionControl: {compact: true},
        dragRotate: false,
        pitchWithRotate: false,
        maxPitch: 0,
      });
    } catch {
      unavailable = true;
      return;
    }
    map = instance;
    if (navigator.webdriver) Object.assign(window, {__replayMap: instance});
    instance.on('error', event => {
      if (String(event.error?.message ?? '').includes('openfreemap') || (event as any).sourceId === 'map') tilesFailed = true;
    });
    instance.touchZoomRotate.disableRotation();
    instance.keyboard.enable();
    instance.addControl(new NavigationControl({showCompass: false}), 'top-right');
    instance.addControl(new ScaleControl({unit: units === 'imperial' ? 'imperial' : 'metric', maxWidth: 90}), 'bottom-left');
    instance.on('load', () => {
      loaded = true;
      try {
        addLayers();
      } catch (error) {
        console.error('[replay] could not draw vehicles', error);
        unavailable = true;
      }
      if (matchMedia('(max-width: 480px)').matches) {
        container?.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
      }
    });
    instance.on('dragstart', () => {
      if (follow) onunfollow();
    });
    instance.on('mousemove', event => {
      const trip = pick(event.point);
      if (trip !== hovered) {
        hovered = trip;
        instance.triggerRepaint();
      }
      instance.getCanvas().style.cursor = trip === null ? '' : 'pointer';
      if (trip === null) tooltip.hide();
      else tooltip.show(event.originalEvent, describe(trip));
    });
    instance.on('mouseout', () => {
      hovered = null;
      tooltip.hide();
    });
    instance.on('click', event => {
      const trip = pick(event.point);
      if (trip !== null) onpick(trip);
    });
    const unsubscribe = playback.onFrame((_, seconds) => {
      track(seconds);
      refreshFocus();
      instance.triggerRepaint();
    });
    return () => {
      unsubscribe();
      loaded = false;
      framed = false;
      layer = undefined;
      map = undefined;
      tooltip.hide();
      instance.remove();
    };
  });

  // A new day: new route lines and colors, the same camera.
  $effect(() => {
    const current = model;
    if (!map || !loaded || !current) return;
    if (!layer) {
      addLayers();
      return;
    }
    readPalette();
    (map.getSource('network') as GeoJSONSource | undefined)?.setData(networkData());
    refreshFocus(true);
    if (!framed) {
      framed = true;
      frameNetwork(0);
    }
    map.triggerRepaint();
  });

  // Recoloring, filtering and the on-time window only change the next frame.
  $effect(() => {
    colorBy;
    route;
    earlyS;
    lateS;
    mode;
    if (!map || !loaded || !map.getLayer('network')) return;
    map.setPaintProperty('network', 'line-color', networkColor() as any);
    map.setPaintProperty('network', 'line-opacity', networkOpacity());
    map.setFilter('network', route >= 0 ? ['==', ['get', 'route'], route] : null);
    refreshFocus(true);
    map.triggerRepaint();
  });

  // Following a new trip flies to it. Letting go leaves the camera where it is.
  let lastFocus: number | null = null;
  $effect(() => {
    const trip = focus;
    const following = follow;
    if (!map || !loaded) return;
    refreshFocus(true);
    if (trip !== null && following && trip !== lastFocus) {
      targetZoom = followZoom();
      if (!playback.playing) {
        const target = focusPoint();
        if (target) map.easeTo({center: target, zoom: targetZoom, duration: reduceMotion ? 0 : 700});
        targetZoom = null;
      }
    }
    if (trip === null && lastFocus !== null) frameNetwork(reduceMotion ? 0 : 700);
    lastFocus = trip;
    map.triggerRepaint();
  });

  // Seeking while paused, or resuming the follow after a drag.
  $effect(() => {
    playback.t;
    const following = follow;
    if (!map || !loaded) return;
    if (!playback.playing && following && focus !== null) track(0);
    refreshFocus();
    map.triggerRepaint();
  });
</script>

<div class="map-frame" style:height={height}>
  <div class="map" bind:this={container} role="application" aria-label="Replay of every vehicle in service, moving along its route"></div>
  {#if unavailable}
    <p class="unavailable">The replay needs WebGL2, which this browser or device has turned off. Every number on the page is still available in the other reports.</p>
  {/if}
  {#if tilesFailed && app.basemap}
    <p class="tile-note fine">The street basemap could not load. Vehicles still draw.</p>
  {/if}
</div>

<style>
  .map-frame { position: relative; min-height: 280px; border: 1px solid var(--rule); border-radius: 4px; overflow: hidden; background: var(--surface); }
  .map { position: absolute; inset: 0; }
  .unavailable { position: absolute; inset: 0; display: grid; place-items: center; padding: 32px; text-align: center; color: var(--muted); max-width: 52ch; margin: auto; }
  .tile-note { position: absolute; left: 8px; top: 8px; background: var(--paper); padding: 3px 8px; border-radius: 3px; }
</style>
