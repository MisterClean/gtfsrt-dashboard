<script lang="ts">
  // One trip, followed: where it is against the schedule now, how that built up
  // stop by stop, and the vehicle's trips before and after it.
  import RouteBadge from '../../components/RouteBadge.svelte';
  import {measure} from '../../lib/actions';
  import {DASH, clock, clockTime, deviation, speedWithUnit, type Units} from '../../lib/format';
  import type {Playback} from '../../lib/playback.svelte';
  import {EARLY, LATE, ReplayModel, statusOf} from '../../lib/replay';
  import {linear, niceRange, ticks} from '../../lib/scale';
  import {tooltip} from '../../lib/tooltip.svelte';

  interface Props {
    model: ReplayModel;
    trip: number;
    playback: Playback;
    earlyS: number;
    lateS: number;
    units: Units;
    follow: boolean;
    onback: () => void;
    onfollow: () => void;
    onpick: (trip: number) => void;
  }
  let {model, trip, playback, earlyS, lateS, units, follow, onback, onfollow, onpick}: Props = $props();

  const data = $derived(model.data);
  const info = $derived(data.trips[trip]);
  const pattern = $derived(data.patterns[info.pattern]);
  const routeMeta = $derived(data.routes[pattern.route]);
  const first = $derived(data.offsets[trip]);
  const end = $derived(data.offsets[trip + 1]);
  const t = $derived(playback.t);
  const here = $derived(model.at(trip, t));
  const status = $derived(here ? statusOf(here.deviation, here.gap, earlyS, lateS) : null);
  const statusWord = (s: number | null) => (s === LATE ? 'late' : s === EARLY ? 'early' : 'on time');
  const statusVar = (s: number | null) => (s === LATE ? 'var(--orange)' : s === EARLY ? 'var(--purple)' : 'var(--blue)');

  const passes = $derived.by(() => {
    const list: {stop: number; name: string; observed: number; scheduled: number}[] = [];
    for (let k = first; k < end; k += 1) {
      list.push({stop: data.stop[k], name: data.stops[pattern.stops[data.stop[k]]]?.name ?? '', observed: data.observed[k], scheduled: data.scheduled[k]});
    }
    return list;
  });
  const startObserved = $derived(passes[0]?.observed ?? 0);
  const endObserved = $derived(passes.at(-1)?.observed ?? 0);
  const runObserved = $derived(endObserved - startObserved);
  const runScheduled = $derived((passes.at(-1)?.scheduled ?? 0) - (passes[0]?.scheduled ?? 0));

  /** Every pattern stop between the first and last pass, with its pass when there was one. */
  const rows = $derived.by(() => {
    if (!passes.length) return [];
    const byStop = new Map(passes.map(pass => [pass.stop, pass]));
    const out: {index: number; name: string; pass: (typeof passes)[number] | null}[] = [];
    for (let index = passes[0].stop; index <= passes[passes.length - 1].stop; index += 1) {
      out.push({index, name: data.stops[pattern.stops[index]]?.name ?? '', pass: byStop.get(index) ?? null});
    }
    return out;
  });
  const passedRows = $derived(rows.filter(row => row.pass && row.pass.observed <= t).length);

  /** The same vehicle's trips that day, for stepping through its work. */
  const block = $derived.by(() => {
    if (!info.vehicle) return {previous: null, next: null};
    const same: number[] = [];
    for (let i = 0; i < data.trips.length; i += 1) if (data.trips[i].vehicle === info.vehicle) same.push(i);
    const at = same.indexOf(trip);
    return {previous: at > 0 ? same[at - 1] : null, next: at >= 0 && at < same.length - 1 ? same[at + 1] : null};
  });
  const tripLabel = (index: number) => {
    const p = data.patterns[data.trips[index].pattern];
    return `${data.routes[p.route].label} at ${clockTime(model.starts[index])}`;
  };

  // ---- Deviation through the trip ----------------------------------------------

  let width = $state(300);
  const height = 128;
  const margin = {top: 10, right: 8, bottom: 20, left: 30};
  const x = $derived(linear([startObserved - 60, endObserved + 60], [margin.left, width - margin.right]));
  const deviations = $derived(passes.map(pass => (pass.observed - pass.scheduled) / 60));
  const domain = $derived(niceRange(Math.min(-2, earlyS / 60, ...deviations), Math.max(lateS / 60 + 1, ...deviations), 3));
  const y = $derived(linear(domain, [height - margin.bottom, margin.top]));
  const yTicks = $derived(ticks(domain[0], domain[1], 3));
  const line = $derived(passes.map((pass, i) => `${i ? 'L' : 'M'}${x(pass.observed).toFixed(1)},${y(deviations[i]).toFixed(1)}`).join(''));
  const timeTicks = $derived.by(() => {
    const span = endObserved - startObserved;
    const step = span > 5400 ? 1800 : span > 2400 ? 900 : 600;
    const list: number[] = [];
    for (let v = Math.ceil(startObserved / step) * step; v <= endObserved; v += step) list.push(v);
    return list;
  });

  function timeAt(event: PointerEvent) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const share = (event.clientX - box.left - margin.left * (box.width / width)) / ((width - margin.left - margin.right) * (box.width / width));
    return startObserved - 60 + Math.max(0, Math.min(1, share)) * (endObserved - startObserved + 120);
  }
  function hoverChart(event: PointerEvent) {
    const time = timeAt(event);
    const at = model.at(trip, Math.max(startObserved, Math.min(endObserved, time)));
    tooltip.show(event, [
      {title: clockTime(time)},
      ...(at ? [{label: statusWord(statusOf(at.deviation, false, earlyS, lateS)), value: deviation(at.deviation)}] : []),
      {note: 'Select to move the replay here'},
    ]);
  }

  // Keep the stop the vehicle last passed in view as it moves down the list.
  // A jump (opening a trip, or seeking) goes straight there; stepping along glides.
  let list = $state<HTMLOListElement>();
  let shown = -1;
  let shownTrip = -1;
  $effect(() => {
    const index = passedRows;
    const current = trip;
    if (!list) return;
    const row = list.children[Math.max(0, index - 1)] as HTMLElement | undefined;
    if (!row) return;
    const top = row.offsetTop - list.offsetTop;
    const jump = current !== shownTrip || Math.abs(index - shown) > 3;
    shown = index;
    shownTrip = current;
    if (jump || top < list.scrollTop + 24 || top > list.scrollTop + list.clientHeight - 48) {
      list.scrollTo({top: Math.max(0, top - 72), behavior: jump ? 'instant' : 'smooth'});
    }
  });
</script>

<div class="trip">
  <div class="bar">
    <button class="btn small quiet" onclick={onback}>
      <svg width="12" height="12" viewBox="0 0 20 20" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      All vehicles
    </button>
    {#if !follow}<button class="btn small" onclick={onfollow}>Follow</button>{/if}
  </div>
  <div class="who">
    <RouteBadge label={routeMeta.label} color={routeMeta.color} textColor={routeMeta.text_color} />
    <h2>{pattern.headsign ? `To ${pattern.headsign}` : routeMeta.long_name || `Route ${routeMeta.label}`}</h2>
  </div>
  <p class="fine">Trip {info.trip_id}{info.vehicle ? ` · Vehicle ${info.vehicle}` : ''} · Scheduled {clockTime(info.sched_start)}–{clockTime(info.sched_end)}</p>

  <dl class="facts">
    <div>
      <dt>Against the schedule</dt>
      {#if here && !here.gap}
        <dd style:color={statusVar(status)}>{deviation(here.deviation)}</dd>
        <span class="fine">{statusWord(status)} at this point</span>
      {:else if here}
        <dd>{DASH}</dd><span class="fine">No positions reported on this stretch</span>
      {:else if t < startObserved}
        <dd>{DASH}</dd><span class="fine">First stop pass at {clockTime(startObserved)}</span>
      {:else}
        <dd style:color={statusVar(statusOf(passes.at(-1)!.observed - passes.at(-1)!.scheduled, false, earlyS, lateS))}>{deviation(passes.at(-1)!.observed - passes.at(-1)!.scheduled)}</dd>
        <span class="fine">at the last stop observed, {clockTime(endObserved)}</span>
      {/if}
    </div>
    <div>
      <dt>Speed</dt>
      <dd>{here ? speedWithUnit(here.speed, units) : DASH}</dd>
      <span class="fine">over the last 90 seconds</span>
    </div>
    <div>
      <dt>Run time</dt>
      <dd>{Math.round(runObserved / 60)} <small>min</small></dd>
      <span class="fine">{runScheduled > 0 ? `${Math.round(runScheduled / 60)} min scheduled between the same stops` : 'between the first and last stops observed'}</span>
    </div>
  </dl>

  <div class="chart">
    <h3>Minutes from schedule, stop by stop</h3>
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="plot" use:measure={w => (width = w)} onpointermove={hoverChart} onpointerleave={() => tooltip.hide()} onclick={event => playback.seek(timeAt(event as unknown as PointerEvent))}>
      <svg viewBox="0 0 {width} {height}" aria-label="Minutes late or early at each stop through the trip">
        <rect class="band" x={margin.left} width={width - margin.left - margin.right} y={y(lateS / 60)} height={y(earlyS / 60) - y(lateS / 60)} />
        {#each yTicks as tick}
          <line class="grid-line" x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} />
          <text x={margin.left - 5} y={y(tick) + 4} text-anchor="end">{tick > 0 ? `+${tick}` : tick}</text>
        {/each}
        {#each timeTicks as tick}
          <text x={x(tick)} y={height - 5} text-anchor="middle">{clock(tick)}</text>
        {/each}
        <path d={line} class="line" />
        {#each passes as pass, i}
          {#if pass.observed <= t}
            <circle cx={x(pass.observed)} cy={y(deviations[i])} r="2.6" fill={statusVar(statusOf(pass.observed - pass.scheduled, false, earlyS, lateS))} />
          {/if}
        {/each}
        {#if t >= startObserved - 60 && t <= endObserved + 60}
          <line class="cursor" x1={x(t)} x2={x(t)} y1={margin.top} y2={height - margin.bottom} />
        {/if}
      </svg>
    </div>
    <p class="fine key"><span class="band-key"></span>On time: {Math.abs(earlyS / 60)} min early to {lateS / 60} min late</p>
  </div>

  {#if block.previous !== null || block.next !== null}
    <div class="block">
      <span class="fine">This vehicle's day</span>
      <div class="block-links">
        {#if block.previous !== null}
          <button class="link" onclick={() => onpick(block.previous!)}>← {tripLabel(block.previous)}</button>
        {/if}
        {#if block.next !== null}
          <button class="link next" onclick={() => onpick(block.next!)}>{tripLabel(block.next)} →</button>
        {/if}
      </div>
    </div>
  {/if}

  <div class="stops">
    <h3>Stops</h3>
    <ol bind:this={list}>
      {#each rows as row, i (row.index)}
        {@const passed = row.pass !== null && row.pass.observed <= t}
        {@const late = row.pass ? row.pass.observed - row.pass.scheduled : null}
        <li class:passed class:current={i === passedRows - 1}>
          <button onclick={() => row.pass && playback.seek(row.pass.observed - 20)} disabled={!row.pass}>
            <span class="mark" style:background={passed && late !== null ? statusVar(statusOf(late, false, earlyS, lateS)) : undefined}></span>
            <span class="name">{row.name}</span>
            <span class="times">
              {#if row.pass}
                <span class="due">{clock(row.pass.scheduled)}</span>
                {#if passed}<span class="dev" style:color={statusVar(statusOf(late!, false, earlyS, lateS))}>{deviation(late)}</span>{/if}
              {:else}
                <span class="due">no pass</span>
              {/if}
            </span>
          </button>
        </li>
      {/each}
    </ol>
  </div>
</div>

<style>
  .trip { display: grid; gap: 14px; min-width: 0; }
  .bar { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-left: -10px; }
  .bar .btn { display: inline-flex; align-items: center; gap: 4px; }
  .who { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .who h2 { font-size: 21px; overflow-wrap: anywhere; }
  .facts { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 16px; border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); padding: 12px 0; }
  .facts > div:first-child { grid-column: 1 / -1; }
  .facts dt { font-size: 12px; font-weight: 600; color: var(--muted); }
  .facts dd { font-size: 26px; font-weight: 650; letter-spacing: -.02em; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .facts > div:first-child dd { font-size: 34px; }
  .facts small { font-size: 13px; font-weight: 400; color: var(--muted); letter-spacing: 0; }
  .chart { display: grid; gap: 4px; }
  h3 { font-size: 13px; }
  .plot { cursor: pointer; }
  .plot svg { display: block; width: 100%; height: auto; overflow: visible; }
  .plot text { font-size: 11px; fill: var(--muted); font-variant-numeric: tabular-nums; }
  .band { fill: var(--blue); opacity: .1; }
  .line { fill: none; stroke: var(--ink); stroke-width: 1.6; stroke-linejoin: round; }
  .cursor { stroke: var(--orange); stroke-width: 1.5; }
  .key { display: flex; align-items: center; gap: 6px; }
  .band-key { width: 12px; height: 12px; border-radius: 2px; background: var(--blue); opacity: .2; }
  .block { display: grid; gap: 2px; }
  .block-links { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .link { all: unset; cursor: pointer; color: var(--copper); font-size: 13px; }
  .link:hover { text-decoration: underline; }
  .link:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; border-radius: 2px; }
  .link.next { margin-left: auto; }
  .stops { display: grid; gap: 4px; }
  ol { list-style: none; max-height: min(42dvh, 380px); overflow-y: auto; border-top: 1px solid var(--rule); scroll-behavior: smooth; }
  li button {
    all: unset; box-sizing: border-box; width: 100%; display: grid; grid-template-columns: 14px minmax(0, 1fr) auto; align-items: center; gap: 8px;
    padding: 5px 4px; border-bottom: 1px solid var(--rule); font-size: 12.5px; color: var(--muted); cursor: pointer;
  }
  li button:hover:not(:disabled) { background: var(--surface); color: var(--ink); }
  li button:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  li button:disabled { cursor: default; opacity: .6; }
  li.passed button { color: var(--ink); }
  li.current button { background: var(--surface-2); }
  .mark { width: 9px; height: 9px; border-radius: 50%; border: 1.5px solid var(--ink); justify-self: center; background: var(--paper); }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .times { display: inline-flex; gap: 8px; font-variant-numeric: tabular-nums; }
  .due { color: var(--muted); }
  .dev { font-weight: 650; min-width: 4.2ch; text-align: right; }
</style>
