<script lang="ts">
  import {sample, vehiclesByHour} from '../lib/archive-sample';
  import {dateLabel} from '../lib/format';

  let {showQuery}: {showQuery: () => void} = $props();
  const y = (vehicles: number) => 107 - vehicles * 1.28;
</script>

<figure>
  <figcaption>
    <h2>Vehicles reporting by hour</h2>
    <p>Sample · {sample.name} · {dateLabel(sample.date, {month: 'short', day: 'numeric', year: 'numeric'})}</p>
  </figcaption>
  <svg viewBox="0 0 390 129" role="img" aria-labelledby="hourly-title hourly-desc">
    <title id="hourly-title">Distinct vehicles per UTC hour</title>
    <desc id="hourly-desc">On November 24, Santa Cruz METRO reported 67 vehicles between 00:00 and 01:00 UTC. The count dropped to 3 at 11:00 and peaked at 73 at 22:00.</desc>
    {#each [0, 25, 50, 75] as tick}
      <line x1="23" x2="387" y1={y(tick)} y2={y(tick)} />
      <text x="16" y={y(tick) + 3} text-anchor="end">{tick}</text>
    {/each}
    {#each vehiclesByHour as count, hour}
      <rect x={25 + hour * 15.15} y={y(count)} width="10.5" height={107 - y(count)}>
        <title>{String(hour).padStart(2, '0')}:00 UTC · {count} vehicles</title>
      </rect>
    {/each}
    {#each [0, 6, 12, 18, 23] as hour}
      <text x={30 + hour * 15.15} y="123" text-anchor="middle">{String(hour).padStart(2, '0')}</text>
    {/each}
  </svg>
  <div class="figure-foot"><span>Hour of day (UTC)</span><a href="#direct-access" onclick={showQuery}>View sample query</a></div>
</figure>

<style>
  figure { align-self: center; border-block: 1px solid var(--rule-strong); padding-block: 16px 12px; min-width: 0; }
  h2 { font: 650 1.05rem/1.35 var(--font-body); letter-spacing: normal; text-transform: none; }
  p, .figure-foot { color: var(--muted); font-size: .875rem; }
  p { margin-block: 2px 9px; }
  svg { display: block; width: 100%; overflow: visible; }
  line { stroke: var(--rule); shape-rendering: crispEdges; }
  rect { fill: var(--blue); }
  text { fill: var(--muted); font: 11px var(--font-body); font-variant-numeric: tabular-nums; }
  .figure-foot { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-top: 5px; }
  a { color: var(--copper); font-weight: 600; }
</style>
