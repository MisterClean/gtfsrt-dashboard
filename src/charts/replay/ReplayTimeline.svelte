<script lang="ts">
  // The day's vehicles in service, minute by minute and split by schedule status,
  // doubling as the replay's time control. Drag across it, or use the arrow keys.
  import {measure} from '../../lib/actions';
  import {clockTime, hourShort, int} from '../../lib/format';
  import {RATES, type Playback, type Rate} from '../../lib/playback.svelte';
  import {EARLY, LATE, NO_REPORTS, ON_TIME} from '../../lib/replay';
  import {PEAKS, linear, niceRange, ticks} from '../../lib/scale';
  import {tooltip} from '../../lib/tooltip.svelte';

  interface Props {
    /** Counts per minute: `[early, on time, late, no reports]` from `from`. */
    curve: {from: number; minutes: number; counts: Uint16Array} | null;
    playback: Playback;
    /** Whether schedule status means anything here. Without it the curve is one total. */
    byStatus: boolean;
    /** A trip's run, marked on the axis while it is being followed. */
    span?: [number, number] | null;
    date: string;
    height?: number;
  }
  let {curve, playback, byStatus, span = null, date, height = 92}: Props = $props();

  let width = $state(600);
  const margin = {top: 8, right: 10, bottom: 20, left: 34};

  const from = $derived(playback.from);
  const to = $derived(Math.max(playback.from + 60, playback.to));
  const x = $derived(linear([from, to], [margin.left, width - margin.right]));
  const totals = $derived.by(() => {
    if (!curve) return new Uint16Array(0);
    const out = new Uint16Array(curve.minutes);
    for (let m = 0; m < curve.minutes; m += 1) {
      for (let s = 0; s < 4; s += 1) out[m] += curve.counts[m * 4 + s];
    }
    return out;
  });
  const peak = $derived(totals.reduce((a, b) => Math.max(a, b), 0));
  const domain = $derived(niceRange(0, Math.max(4, peak), 5));
  const y = $derived(linear(domain, [height - margin.bottom, margin.top]));
  const yTicks = $derived(ticks(domain[0], domain[1], 2));

  // Late along the baseline, where it is easiest to read, then on time, early and unknown.
  const ORDER = [LATE, ON_TIME, EARLY, NO_REPORTS] as const;
  const FILLS = {[LATE]: 'var(--orange)', [ON_TIME]: 'var(--blue)', [EARLY]: 'var(--purple)', [NO_REPORTS]: 'var(--rule-strong)'};
  const layers = $derived.by(() => {
    if (!curve || width < 40) return [];
    const {minutes, counts} = curve;
    // At most one point per two pixels keeps the paths light without losing the shape.
    const step = Math.max(1, Math.floor(minutes / Math.max(1, (width - margin.left - margin.right) / 2)));
    const xs: number[] = [];
    for (let m = 0; m < minutes; m += step) xs.push(m);
    const base = new Float64Array(xs.length);
    const order = byStatus ? ORDER : ([LATE] as const);
    return order.map(status => {
      const top = xs.map((m, i) => {
        let value = 0;
        if (byStatus) value = counts[m * 4 + status];
        else for (let s = 0; s < 4; s += 1) value += counts[m * 4 + s];
        return base[i] + value;
      });
      let d = '';
      xs.forEach((m, i) => (d += `${i ? 'L' : 'M'}${x(curve.from + m * 60).toFixed(1)},${y(top[i]).toFixed(1)}`));
      for (let i = xs.length - 1; i >= 0; i -= 1) d += `L${x(curve.from + xs[i] * 60).toFixed(1)},${y(base[i]).toFixed(1)}`;
      top.forEach((value, i) => (base[i] = value));
      return {status, d: `${d}Z`, fill: byStatus ? FILLS[status] : 'var(--ink)'};
    });
  });

  const hourTicks = $derived.by(() => {
    const first = Math.ceil(from / 3600);
    const last = Math.floor(to / 3600);
    const every = width < 460 ? 6 : width < 760 ? 3 : 2;
    const list: number[] = [];
    for (let h = first; h <= last; h += 1) if (h % every === 0) list.push(h);
    return list;
  });

  const minuteAt = (t: number) => (curve ? Math.max(0, Math.min(curve.minutes - 1, Math.round((t - curve.from) / 60))) : 0);
  const countsAt = (t: number) => {
    if (!curve) return null;
    const m = minuteAt(t);
    return {early: curve.counts[m * 4 + EARLY], on: curve.counts[m * 4 + ON_TIME], late: curve.counts[m * 4 + LATE], unknown: curve.counts[m * 4 + NO_REPORTS]};
  };

  function hover(event: PointerEvent) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const t = from + ((event.clientX - box.left - margin.left) / (box.width - margin.left - margin.right)) * (to - from);
    const counts = countsAt(t);
    if (!counts) return;
    const total = counts.early + counts.on + counts.late + counts.unknown;
    tooltip.show(event, [
      {title: clockTime(t)},
      {label: 'In service', value: int(total)},
      ...(byStatus ? [{label: 'Late', value: int(counts.late)}, {label: 'On time', value: int(counts.on)}, {label: 'Early', value: int(counts.early)}] : []),
      {note: 'Select or drag to move the replay'},
    ]);
  }

  const rateLabel = (rate: Rate) => `${rate}×`;
  const rateName = (rate: Rate) => (rate < 60 ? `${rate} times real time` : `${rate / 60} ${rate === 60 ? 'minute' : 'minutes'} of service each second`);
</script>

<div class="timeline">
  <div class="readout">
    <button class="btn small play" aria-label={playback.playing ? 'Pause the replay' : 'Play the replay'} onclick={() => playback.toggle()}>
      {#if playback.playing}
        <svg width="12" height="12" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3h3.5v14H5zM11.5 3H15v14h-3.5z" fill="currentColor"/></svg>
        Pause
      {:else}
        <svg width="12" height="12" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3l12 7-12 7z" fill="currentColor"/></svg>
        Play
      {/if}
    </button>
    <output class="clock" for="replay-time" aria-live="off">{clockTime(playback.t)}</output>
    <span class="day">{date}</span>
    <div class="seg rates" role="group" aria-label="Playback speed">
      {#each RATES as rate}
        <button aria-pressed={playback.rate === rate} aria-label={rateName(rate)} title={rateName(rate)} onclick={() => (playback.rate = rate)}>{rateLabel(rate)}</button>
      {/each}
    </div>
  </div>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="track" use:measure={w => (width = w)} onpointermove={hover} onpointerleave={() => tooltip.hide()}>
    <svg viewBox="0 0 {width} {height}" aria-hidden="true">
      {#each PEAKS as [a, b]}
        {#if x(b * 3600) > margin.left && x(a * 3600) < width - margin.right}
          <rect class="peak-band" x={Math.max(margin.left, x(a * 3600))} y={margin.top} width={Math.min(width - margin.right, x(b * 3600)) - Math.max(margin.left, x(a * 3600))} height={height - margin.top - margin.bottom} />
        {/if}
      {/each}
      {#each yTicks as tick}
        <line class="grid-line" x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} />
        <text x={margin.left - 6} y={y(tick) + 4} text-anchor="end">{tick}</text>
      {/each}
      {#each layers as layer (layer.status)}
        <path d={layer.d} fill={layer.fill} class="area" />
      {/each}
      {#each hourTicks as h}
        <text x={x(h * 3600)} y={height - 5} text-anchor="middle">{hourShort(h)}</text>
      {/each}
      {#if span}
        <rect class="span" x={x(span[0])} y={height - margin.bottom + 1} width={Math.max(2, x(span[1]) - x(span[0]))} height="3" />
      {/if}
      <line class="cursor" x1={x(playback.t)} x2={x(playback.t)} y1={margin.top - 4} y2={height - margin.bottom} />
      <circle class="dot" cx={x(playback.t)} cy={margin.top - 4} r="4" />
    </svg>
    <input
      id="replay-time"
      type="range"
      min={from}
      max={to}
      step="60"
      value={playback.t}
      aria-label="Time of day shown in the replay"
      aria-valuetext={clockTime(playback.t)}
      style:left="{margin.left}px"
      style:width="calc(100% - {margin.left + margin.right}px)"
      oninput={event => playback.seek(Number(event.currentTarget.value))}
    />
  </div>
</div>

<style>
  .timeline { display: grid; gap: 4px; }
  .readout { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
  .clock { font: 800 27px/1 var(--font-display); text-transform: uppercase; min-width: 5.4ch; font-variant-numeric: tabular-nums; }
  .day { font-size: 13px; color: var(--muted); }
  .rates { margin-left: auto; }
  .rates button { font-variant-numeric: tabular-nums; }
  .track { position: relative; border-radius: 4px; touch-action: pan-y; }
  .track:focus-within { outline: 3px solid var(--focus); outline-offset: 2px; }
  .track svg { display: block; width: 100%; height: auto; overflow: visible; }
  .track text { font-size: 11px; fill: var(--muted); font-variant-numeric: tabular-nums; }
  .area { opacity: .85; }
  .span { fill: var(--ink); }
  .cursor { stroke: var(--orange); stroke-width: 1.5; }
  .dot { fill: var(--orange); stroke: var(--paper); stroke-width: 2; }
  input {
    position: absolute; top: 0; bottom: 18px; height: calc(100% - 18px); margin: 0; opacity: 0; appearance: none;
    -webkit-appearance: none; cursor: ew-resize; touch-action: pan-y;
  }
  input::-webkit-slider-thumb { -webkit-appearance: none; width: 2px; height: 140px; }
  input::-moz-range-thumb { width: 2px; height: 140px; border: 0; }
</style>
