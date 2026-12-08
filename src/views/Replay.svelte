<script lang="ts">
  // The day as it happened: every observed trip moving along its route, colored by
  // how it stood against the schedule. Select a vehicle to follow that trip.
  import {onDestroy, untrack} from 'svelte';
  import ReplayTimeline from '../charts/replay/ReplayTimeline.svelte';
  import TripPanel from '../charts/replay/TripPanel.svelte';
  import RouteBadge from '../components/RouteBadge.svelte';
  import SpeedLegend from '../components/SpeedLegend.svelte';
  import Term from '../components/Term.svelte';
  import {engine} from '../engine/client';
  import type {ReplayResult} from '../engine/types';
  import {DASH, clockTime, dateLabel, deviation, int, isoDate, pct, plural, speedWithUnit} from '../lib/format';
  import {Playback} from '../lib/playback.svelte';
  import {EARLY, LATE, NO_REPORTS, ON_TIME, ReplayModel, statusOf} from '../lib/replay';
  import {resource} from '../lib/resource.svelte';
  import {isGpsDay} from '../lib/stats';
  import {app} from '../lib/state.svelte';
  import ReplayMap, {type ColorBy} from '../map/ReplayMap.svelte';

  const playback = new Playback();
  onDestroy(() => playback.destroy());
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let colorBy = $state<ColorBy>('status');
  let routeId = $state('');
  let focus = $state<number | null>(null);
  let follow = $state(true);

  const date = $derived(app.replayDate && app.loadedDates.includes(app.replayDate) ? app.replayDate : (app.loadedDates.at(-1) ?? null));
  const iso = $derived(date ? isoDate(date) : '');

  const replay = resource<ReplayResult & {date: number}>(() => {
    app.version;
    const day = date;
    if (!day || !app.hasResults) return null;
    return {key: String(day), load: async () => ({...(await engine.replay(day)), date: day})};
  });
  const model = $derived(replay.value?.data && replay.value.date === date ? new ReplayModel(replay.value.data) : null);
  const curve = $derived(model ? model.statusByMinute(app.earlyS, app.lateS) : null);
  const routeIndex = $derived(model && routeId ? model.data.routes.findIndex(r => r.id === routeId) : -1);
  const routeOptions = $derived(model ? [...model.data.routes].sort((a, b) => a.label.localeCompare(b.label, undefined, {numeric: true})) : []);
  const dayRow = $derived(app.overview?.days.find(day => day.date === iso) ?? null);
  const gpsOnly = $derived(!!dayRow && isGpsDay(dayRow));

  /** The minute with the most vehicles behind schedule, or the busiest if none are. */
  function worstMoment(m: ReplayModel) {
    const counts = m.statusByMinute(app.earlyS, app.lateS);
    let best = 0;
    let bestValue = -1;
    for (let i = 0; i < counts.minutes; i += 1) {
      const late = counts.counts[i * 4 + LATE];
      const total = late + counts.counts[i * 4 + ON_TIME] + counts.counts[i * 4 + EARLY];
      const value = late * 1000 + total;
      if (value > bestValue) {
        bestValue = value;
        best = i;
      }
    }
    return counts.from + best * 60;
  }

  // A new day starts the replay; the same day, refreshed, carries on where it was.
  let opened: string | null = null;
  $effect(() => {
    const m = model;
    if (!m) return;
    untrack(() => {
      playback.setRange(Math.floor(m.first / 60) * 60, m.last);
      const wanted = app.replayTrip ? m.data.trips.findIndex(trip => trip.trip_id === app.replayTrip) : -1;
      focus = wanted >= 0 ? wanted : null;
      if (opened === m.data.date) return;
      opened = m.data.date;
      // Open just before the worst of the day, so it builds on screen.
      const start = app.replayTime ?? (focus !== null ? m.starts[focus] - 90 : worstMoment(m) - 20 * 60);
      playback.seek(start);
      if (!reduceMotion && app.replayTime === null) playback.play();
    });
  });

  // The link follows the trip, and the moment once the replay is paused.
  $effect(() => {
    const trip = focus;
    const m = model;
    if (!m) return;
    untrack(() => {
      const id = trip === null ? null : (m.data.trips[trip]?.trip_id ?? null);
      if (id !== app.replayTrip) {
        app.replayTrip = id;
        app.writeUrl();
      }
    });
  });
  let urlTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const t = playback.t;
    const playing = playback.playing;
    clearTimeout(urlTimer);
    urlTimer = setTimeout(() => {
      app.replayTime = playing ? null : Math.round(t);
      if (app.view === 'replay') app.writeUrl();
    }, 400);
  });
  onDestroy(() => clearTimeout(urlTimer));

  function chooseDay(value: number) {
    app.replayDate = value;
    app.replayTrip = null;
    app.replayTime = null;
    focus = null;
    app.writeUrl();
  }

  function pick(trip: number) {
    if (!model) return;
    focus = trip;
    follow = true;
    // A trip that isn't running now starts from its first stop.
    if (playback.now < model.starts[trip] || playback.now > model.ends[trip]) playback.seek(model.starts[trip] - 60);
  }

  // ---- What is happening now ----------------------------------------------------

  const live = $derived.by(() => {
    const m = model;
    const t = playback.t;
    if (!m) return null;
    const counts = [0, 0, 0, 0];
    let speedSum = 0;
    let moving = 0;
    const behind: {trip: number; deviation: number}[] = [];
    for (const trip of m.running(t)) {
      if (routeIndex >= 0 && m.data.patterns[m.data.trips[trip].pattern].route !== routeIndex) continue;
      const here = m.at(trip, t);
      if (!here) continue;
      counts[statusOf(here.deviation, here.gap, app.earlyS, app.lateS)] += 1;
      if (!here.gap) {
        speedSum += here.speed;
        moving += 1;
        behind.push({trip, deviation: here.deviation});
      }
    }
    behind.sort((a, b) => b.deviation - a.deviation);
    const total = counts[0] + counts[1] + counts[2] + counts[3];
    const measured = total - counts[NO_REPORTS];
    return {
      total, counts, measured,
      speed: moving ? speedSum / moving : null,
      behind: behind.slice(0, 6),
    };
  });

  const span = $derived<[number, number] | null>(model && focus !== null ? [model.starts[focus], model.ends[focus]] : null);
  const statusVar = (deviationS: number) => {
    const status = statusOf(deviationS, false, app.earlyS, app.lateS);
    return status === LATE ? 'var(--orange)' : status === EARLY ? 'var(--purple)' : 'var(--blue)';
  };
  const lateWindow = $derived(`${app.lateS / 60} min`);

  function key(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, select, textarea, button, a, [contenteditable], .maplibregl-map')) return;
    if (event.key === ' ') {
      event.preventDefault();
      playback.toggle();
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      playback.seek(playback.now + (event.key === 'ArrowRight' ? 60 : -60) * (event.shiftKey ? 10 : 1));
    } else if (event.key === 'Escape' && focus !== null) {
      focus = null;
    }
  }

  // Automated browser tests drive the clock directly.
  if (navigator.webdriver) {
    Object.assign(window, {__replay: {playback, get model() { return model; }, pick, unfocus: () => (focus = null), setColor: (value: ColorBy) => (colorBy = value)}});
  }
</script>

<svelte:window onkeydown={key} />

<div class="page replay-page">
  <div class="head">
    <div class="title">
      <h1>Replay</h1>
      <p class="note">
        Every observed trip{iso ? ` on ${dateLabel(iso, {weekday: 'long', month: 'long', day: 'numeric'})}` : ''}, moving along its route from one stop pass to the next.
        Select a vehicle to follow its trip.
      </p>
    </div>
    <div class="tools">
      {#if app.loadedDates.length > 1}
        <label>
          <span class="sr-only">Service day</span>
          <select class="input" value={date} onchange={event => chooseDay(Number(event.currentTarget.value))}>
            {#each app.loadedDates as day}<option value={day}>{dateLabel(isoDate(day))}</option>{/each}
          </select>
        </label>
      {/if}
      <div class="seg" role="group" aria-label="Color vehicles by">
        <button aria-pressed={colorBy === 'status'} onclick={() => (colorBy = 'status')}>Schedule</button>
        <button aria-pressed={colorBy === 'speed'} onclick={() => (colorBy = 'speed')}>Speed</button>
        <button aria-pressed={colorBy === 'route'} onclick={() => (colorBy = 'route')}>Route</button>
      </div>
      <label>
        <span class="sr-only">Route</span>
        <select class="input route-select" bind:value={routeId}>
          <option value="">All routes</option>
          {#each routeOptions as r}<option value={r.id}>{r.label}{r.long_name && r.long_name !== r.label ? ` ${r.long_name}` : ''}</option>{/each}
        </select>
      </label>
    </div>
  </div>

  {#if replay.failure}
    <p class="banner error" role="alert">The replay could not be loaded. {replay.failure}</p>
  {:else if replay.value && !replay.value.data}
    <p class="banner" role="status">
      {#if gpsOnly}
        {dateLabel(iso)} was measured from GPS speeds alone, because its vehicles could not be matched to a schedule. A replay follows trips from stop to stop, so it needs days matched to a schedule.
      {:else}
        There are no stop passes saved on this device for {dateLabel(iso)}. Clear the saved results in Data &amp; methods and analyze the day again to replay it.
      {/if}
    </p>
  {/if}

  <div class="layout">
    <div class="main-col">
      <ReplayMap
        {model} {playback} {colorBy} route={routeIndex} {focus} {follow}
        earlyS={app.earlyS} lateS={app.lateS} mode={app.scaleMode} units={app.units}
        height="calc(100dvh - 330px)"
        onpick={pick}
        onunfollow={() => (follow = false)}
      />
      <div class="legend" aria-label="Vehicle colors">
        {#if colorBy === 'status'}
          <span class="key"><span class="dot" style:background="var(--purple)"></span>More than {Math.abs(app.earlyS / 60)} min early</span>
          <span class="key"><span class="dot" style:background="var(--blue)"></span>On time</span>
          <span class="key"><span class="dot" style:background="var(--orange)"></span>{lateWindow} late or more</span>
        {:else if colorBy === 'speed'}
          <SpeedLegend mode={app.scaleMode} units={app.units} />
        {:else}
          <span class="key">Each route in its published color</span>
        {/if}
        <span class="key"><span class="ring"></span>No positions reported</span>
        {#if focus !== null}<span class="key"><span class="ring scheduled"></span>Where the schedule had it</span>{/if}
      </div>
      <ReplayTimeline {curve} {playback} byStatus={colorBy !== 'route'} {span} date={iso ? dateLabel(iso) : ''} />
    </div>

    <aside class="side">
      {#if model && focus !== null && focus < model.tripCount}
        <TripPanel
          {model} trip={focus} {playback} earlyS={app.earlyS} lateS={app.lateS} units={app.units} {follow}
          onback={() => (focus = null)}
          onfollow={() => (follow = true)}
          onpick={pick}
        />
      {:else}
        <dl class="facts">
          <div>
            <dt>In service</dt>
            <dd>{live ? int(live.total) : DASH}</dd>
            <span class="fine">trips under way at {clockTime(playback.t)}</span>
          </div>
          <div>
            <dt><Term topic="ontime">Running late</Term></dt>
            <dd style:color={live?.measured ? 'var(--orange)' : undefined}>{live?.measured ? pct(live.counts[LATE] / live.measured) : DASH}</dd>
            <span class="fine">{live ? `${int(live.counts[LATE])} at least ${lateWindow} behind` : ''}</span>
          </div>
          <div>
            <dt><Term topic="ontime">On time</Term></dt>
            <dd>{live?.measured ? pct(live.counts[ON_TIME] / live.measured) : DASH}</dd>
            <span class="fine">{live ? `${int(live.counts[EARLY])} running early` : ''}</span>
          </div>
          <div>
            <dt><Term topic="speed">Moving at</Term></dt>
            <dd>{live?.speed ? speedWithUnit(live.speed, app.units) : DASH}</dd>
            <span class="fine">average over the last 90 seconds</span>
          </div>
        </dl>

        {#if model && live?.behind.length}
          <div class="behind">
            <h3>Furthest behind right now</h3>
            <ol>
              {#each live.behind as row (row.trip)}
                {@const info = model.data.trips[row.trip]}
                {@const pattern = model.data.patterns[info.pattern]}
                {@const r = model.data.routes[pattern.route]}
                <li>
                  <button onclick={() => pick(row.trip)}>
                    <RouteBadge label={r.label} color={r.color} textColor={r.text_color} />
                    <span class="where">{pattern.headsign ? `To ${pattern.headsign}` : r.long_name}</span>
                    <span class="dev" style:color={statusVar(row.deviation)}>{deviation(row.deviation)}</span>
                  </button>
                </li>
              {/each}
            </ol>
          </div>
        {/if}

        {#if model}
          <p class="note">
            {plural(model.tripCount, 'trip')} of {int(model.data.trips_scheduled)} scheduled were observed and can be replayed.
            Each vehicle is placed at the stops it was measured passing, and moves at an even pace between them along the route line, so a stop mid-block reads as slow movement.
            A hollow dot had no positions reported on that stretch.
          </p>
        {:else if replay.pending}
          <p class="note" role="status">Loading the day's trips…</p>
        {/if}
        <p class="fine">Space plays or pauses. The arrow keys step a minute, ten with Shift.</p>
      {/if}
      <div class="basemap">
        <label><input type="checkbox" checked={app.basemap} onchange={event => app.setBasemap(event.currentTarget.checked)} /> Show street basemap</label>
      </div>
    </aside>
  </div>
</div>

<style>
  .replay-page { gap: 12px; padding-top: 14px; padding-bottom: 28px; }
  .head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 8px 24px; }
  .title { display: grid; gap: 2px; min-width: 0; flex: 1 1 320px; }
  .title h1 { font-size: 30px; }
  .tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .tools .input { height: 34px; }
  .route-select { width: 170px; }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 24px; align-items: start; }
  .main-col { display: grid; gap: 8px; min-width: 0; }
  .side { display: grid; gap: 18px; position: sticky; top: 72px; min-width: 0; }
  .legend .dot { width: 10px; height: 10px; border-radius: 50%; border: 1.5px solid var(--paper); box-shadow: 0 0 0 1px var(--rule-strong); }
  .legend .ring { width: 10px; height: 10px; border-radius: 50%; border: 2px solid var(--faint); }
  .legend .ring.scheduled { border-color: var(--gray-series); width: 13px; height: 13px; }
  .facts { display: grid; grid-template-columns: 1fr 1fr; gap: 14px 16px; }
  .facts dt { font-size: 12px; font-weight: 600; color: var(--muted); }
  .facts dd { font-size: 26px; font-weight: 650; letter-spacing: -.02em; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .behind { display: grid; gap: 6px; padding-top: 14px; border-top: 1px solid var(--rule); }
  .behind h3 { font-size: 13px; }
  .behind ol { list-style: none; border-top: 1px solid var(--rule); }
  .behind button {
    all: unset; box-sizing: border-box; width: 100%; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px;
    padding: 6px 4px; border-bottom: 1px solid var(--rule); cursor: pointer; font-size: 13px;
  }
  .behind button:hover { background: var(--surface); }
  .behind button:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .where { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
  .dev { font-weight: 650; font-variant-numeric: tabular-nums; }
  .basemap { padding-top: 14px; border-top: 1px solid var(--rule); }
  .basemap label { display: flex; gap: 6px; align-items: center; font-size: 13px; }
  @media (max-width: 1000px) {
    .layout { grid-template-columns: minmax(0, 1fr); }
    .side { position: static; }
  }
</style>
