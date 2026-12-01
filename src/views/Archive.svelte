<script lang="ts">
  import {onMount} from 'svelte';
  import {ALMANAC_ARCHIVE_ID, almanacArchive, loadArchives} from '../engine/archives';
  import type {Feed} from '../engine/types';
  import {bytes, plural} from '../lib/format';

  const home = new URL('../', location.href);
  let archive = $state.raw(almanacArchive(home.href));
  const labels = {
    vehicle_positions: 'Vehicle positions',
    trip_updates: 'Trip updates',
    service_alerts: 'Service alerts',
  };
  type Agency = {id: string; name: string; min: string; max: string; feeds: Feed[]};
  type File = NonNullable<Awaited<ReturnType<typeof archive.files>>[number]>;
  let agencies = $state<Agency[]>([]);
  let agencyId = $state('');
  let date = $state('');
  let catalogState = $state<'loading' | 'error' | 'ready'>('loading');
  let result = $state<{status: 'idle' | 'loading' | 'ready' | 'error'; files: File[]}>({status: 'idle', files: []});
  let request: AbortController | null = null;
  const agency = $derived(agencies.find(item => item.id === agencyId));
  const positionFeed = $derived(agency?.feeds.find(feed => feed.feed_type === 'vehicle_positions'));
  const dashboardLink = $derived(positionFeed && `../?${new URLSearchParams({source: ALMANAC_ARCHIVE_ID, feed: positionFeed.base64url})}`);
  const queryFile = $derived(result.files.find(file => file.table === 'vehicle_positions') ?? result.files[0]);
  const totalFeeds = $derived(agencies.reduce((count, item) => count + item.feeds.length, 0));

  onMount(() => {
    const colors = matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => {
      document.documentElement.dataset.theme = colors.matches ? 'dark' : 'light';
    };
    applyTheme();
    colors.addEventListener('change', applyTheme);
    void loadCatalog();
    return () => {
      colors.removeEventListener('change', applyTheme);
      request?.abort();
    };
  });

  async function loadCatalog() {
    catalogState = 'loading';
    try {
      const source = (await loadArchives(home.href)).get(ALMANAC_ARCHIVE_ID);
      archive = almanacArchive(home.href, source?.info.delivery === 'r2');
      const groups = new Map<string, Agency>();
      for (const feed of await archive.catalog()) {
        if (!feed.agency_id || !feed.agency_name) continue;
        const group = groups.get(feed.agency_id);
        if (group) {
          group.feeds.push(feed);
          if (feed.date_min < group.min) group.min = feed.date_min;
          if (feed.date_max > group.max) group.max = feed.date_max;
        } else {
          groups.set(feed.agency_id, {id: feed.agency_id, name: feed.agency_name, min: feed.date_min, max: feed.date_max, feeds: [feed]});
        }
      }
      agencies = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
      if (agencies.length) selectAgency(agencies[0].id);
      catalogState = 'ready';
    } catch {
      catalogState = 'error';
    }
  }

  function clearFiles() {
    request?.abort();
    request = null;
    result = {status: 'idle', files: []};
  }

  function selectAgency(id: string) {
    clearFiles();
    agencyId = id;
    date = agencies.find(item => item.id === id)?.max ?? '';
  }

  async function findFiles(event: SubmitEvent) {
    event.preventDefault();
    const day = date;
    const selected = agency;
    if (!selected || day < selected.min || day > selected.max) return;
    clearFiles();
    const controller = new AbortController();
    request = controller;
    result = {status: 'loading', files: []};
    try {
      const files = await archive.files(selected.feeds.filter(feed => day >= feed.date_min && day <= feed.date_max), day, controller.signal);
      if (request !== controller) return;
      result = {status: 'ready', files: files.filter(file => file !== null)};
    } catch {
      if (request === controller) result = {status: 'error', files: []};
    }
  }

  function httpsLink(value: string | undefined) {
    try {
      const url = new URL(value ?? '');
      return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
    } catch {
      return undefined;
    }
  }
</script>

<header class="archive-header">
  <a class="brand" href="../">Transit Almanac</a>
  <a href="../">Go to dashboard</a>
</header>

<main class="page archive-page">
  <section class="intro">
    <h1>GTFS-Realtime archive</h1>
    <p class="lede">Download daily vehicle positions, trip updates, and service alerts as Parquet. Files are organized by UTC date.</p>
    <div class="links">
      <a href={archive.catalogUrl}>JSON inventory</a>
      <a href={archive.scheduleCatalogUrl}>Schedule catalog</a>
    </div>
  </section>

  <section class="catalog" aria-labelledby="find-title">
    <h2 id="find-title">Find a day</h2>
    {#if catalogState === 'loading'}
      <p role="status">Loading the archive inventory…</p>
    {:else if catalogState === 'error'}
      <p class="banner error" role="alert">The archive inventory couldn’t be loaded.</p>
      <button class="btn" onclick={loadCatalog}>Retry inventory</button>
    {:else if !agencies.length}
      <p>No agencies have published files yet.</p>
    {:else}
      <form onsubmit={findFiles}>
        <label>Agency
          <select value={agencyId} onchange={event => selectAgency(event.currentTarget.value)}>
            {#each agencies as item (item.id)}
              <option value={item.id}>{item.name}</option>
            {/each}
          </select>
        </label>
        <label>Date (UTC)
          <input type="date" required bind:value={date} min={agency?.min} max={agency?.max} onchange={clearFiles} />
        </label>
        <button class="btn primary" disabled={!date || result.status === 'loading'}>Find files</button>
      </form>
      {#if agency}
        <p class="fine">Archive coverage for {agency.name} runs from {agency.min} to {agency.max}.</p>
      {/if}
      {#if dashboardLink}<a href={dashboardLink}>Analyze this agency in Transit Almanac</a>{/if}

      {#if result.status === 'loading'}
        <p role="status">Checking the published files…</p>
      {:else if result.status === 'error'}
        <p class="banner error" role="alert">The archive couldn’t complete this lookup. Try finding the files again.</p>
      {:else if result.status === 'ready'}
        {#if result.files.length}
          <ul class="downloads" aria-label={`Published files for ${date}`}>
            {#each result.files as file (file.url)}
              {@const label = labels[file.table as keyof typeof labels]}
              <li>
                <div><strong>{label}</strong>
                  <span class="fine">{bytes(file.bytes ?? 0)}{file.rows !== undefined ? ` · ${file.rows.toLocaleString()} rows` : ''}</span>
                </div>
                <a class="btn small" aria-label={`Download ${label} Parquet`} href={file.url} download>Download Parquet</a>
              </li>
            {/each}
          </ul>
        {:else}
          <p role="status">No files were published for this agency and date.</p>
        {/if}
      {/if}
    {/if}
  </section>

  {#if queryFile}
    <section class="query">
      <h2>Query with DuckDB</h2>
      <pre><code>{`INSTALL httpfs;\nLOAD httpfs;\n\nSELECT *\nFROM read_parquet('${queryFile.url}')\nLIMIT 100;`}</code></pre>
    </section>
  {/if}

  {#if agencies.length}
    <section class="providers" aria-labelledby="coverage-title">
      <h2 id="coverage-title">Coverage and attribution</h2>
      <p>{plural(agencies.length, 'agency', 'agencies')} and {plural(totalFeeds, 'feed')}. Transit Almanac converts agency-provided observations to Parquet. Data is provided as is. This is an independent archive.</p>
      <ul>
        {#each agencies as item (item.id)}
          {@const feed = item.feeds[0]}
          {@const terms = httpsLink(feed.terms)}
          <li>{feed.provider ?? item.name}{#if terms} <a href={terms}>Data terms</a>{/if}</li>
        {/each}
      </ul>
    </section>
  {/if}
</main>

<style>
  .archive-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 20px; min-height: 56px; padding: 10px var(--gutter); border-bottom: 1px solid var(--rule); }
  .brand { font: 800 21px/1 var(--font-display); text-transform: uppercase; text-decoration: none; }
  .archive-page { max-width: 1040px; margin-inline: auto; }
  .intro, .catalog, .query, .providers { display: grid; gap: 12px; justify-items: start; }
  .catalog, .query, .providers { border-top: 1px solid var(--rule); padding-top: 20px; }
  .intro p, .providers p { max-width: 72ch; }
  .links, form { display: flex; flex-wrap: wrap; align-items: end; gap: 10px 16px; max-width: 100%; }
  label { display: grid; gap: 4px; min-width: 0; font-size: 13px; color: var(--muted); }
  label :is(select, input) { max-width: 100%; min-height: 36px; padding: 0 9px; background: var(--paper); color: var(--ink); border: 1px solid var(--rule-strong); border-radius: 4px; }
  .downloads { display: grid; width: 100%; max-width: 660px; padding: 0; list-style: none; border-top: 1px solid var(--rule); }
  .downloads li { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px 16px; padding: 8px 0; border-bottom: 1px solid var(--rule); }
  .downloads li div { display: grid; gap: 2px; }
  .downloads a { text-decoration: none; }
  pre { width: 100%; min-width: 0; margin: 0; padding: 12px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--surface); }
  .providers ul { padding-inline-start: 18px; }
  .providers li + li { margin-top: 4px; }
  .providers li a { margin-inline-start: 4px; }
</style>
