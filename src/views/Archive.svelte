<script lang="ts">
  import {onMount} from 'svelte';
  import ArchiveAccess from '../components/ArchiveAccess.svelte';
  import ArchiveFigure from '../components/ArchiveFigure.svelte';
  import {ALMANAC_ARCHIVE_ID, almanacArchive, loadArchives} from '../engine/archives';
  import type {Feed} from '../engine/types';
  import {browserSample, fileLabels, sample, type ArchiveExample} from '../lib/archive-sample';
  import {bytes, dateLabel, plural} from '../lib/format';

  const home = new URL('../', location.href);
  let archive = $state.raw(almanacArchive(home.href, true));
  const sourceLink = `../?source=${ALMANAC_ARCHIVE_ID}`;
  const sampleApp = `${sourceLink}&${new URLSearchParams({feed: browserSample.feedKey, from: browserSample.date, to: browserSample.date})}`;
  type Agency = {id: string; name: string; min: string; max: string; feeds: Feed[]};
  type ArchiveFile = NonNullable<Awaited<ReturnType<typeof archive.files>>[number]>;

  let agencies = $state.raw<Agency[]>([]);
  let agencyId = $state('');
  let date = $state('');
  let catalogState = $state<'loading' | 'error' | 'ready'>('loading');
  let result = $state.raw<{status: 'idle' | 'loading' | 'ready' | 'error'; files: ArchiveFile[]}>({status: 'idle', files: []});
  let request: AbortController | null = null;
  let example = $state.raw<ArchiveExample>(sample);
  let tool = $state<'curl' | 'sql'>('curl');

  const agency = $derived(agencies.find(item => item.id === agencyId));
  const positionFeeds = $derived(agency?.feeds.filter(feed => feed.feed_type === 'vehicle_positions') ?? []);
  const totalFeeds = $derived(agencies.reduce((count, item) => count + item.feeds.length, 0));

  onMount(() => {
    const colors = matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => { document.documentElement.dataset.theme = colors.matches ? 'dark' : 'light'; };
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
      catalogState = 'ready';
      if (agencies.length) {
        selectAgency(groups.has(browserSample.agency) ? browserSample.agency : agencies[0].id);
        void findFiles();
      }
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

  async function findFiles() {
    const day = date;
    const selected = agency;
    if (!selected || !day || day < selected.min || day > selected.max) return;
    clearFiles();
    const controller = new AbortController();
    request = controller;
    result = {status: 'loading', files: []};
    try {
      const files = await archive.files(selected.feeds.filter(feed => day >= feed.date_min && day <= feed.date_max), day, controller.signal);
      if (request === controller) result = {status: 'ready', files: files.filter(file => file !== null)};
    } catch {
      if (request === controller) result = {status: 'error', files: []};
    }
  }

  function showSampleQuery() {
    example = sample;
    tool = 'sql';
  }

  function showFileQuery(file: ArchiveFile) {
    if (!agency) return;
    example = {
      agency: agency.id, name: agency.name, date, table: file.table as ArchiveExample['table'],
      base: new URL('.', archive.catalogUrl).href, url: file.url,
      feedKey: result.files.filter(item => item.table === file.table).length > 1 ? file.feedKey : undefined,
    };
    tool = 'sql';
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

<a class="skip" href="#main">Skip to archive</a>
<header class="masthead">
  <div class="archive-frame">
    <a class="brand" href="../"><img src="../favicon.svg" width="30" height="30" alt="" />Transit Almanac</a>
    <nav aria-label="Archive sections">
      <a href="#files">File finder</a><a href="#direct-access">Code examples</a>
    </nav>
  </div>
</header>

<main id="main" class="archive-frame">
  <section class="intro" aria-labelledby="archive-title">
    <div>
      <h1 id="archive-title">GTFS-Realtime <span>archive</span></h1>
      <p class="intro-copy">We check transit agency feeds every 30 seconds and save their vehicle positions, arrival predictions and service alerts as daily Parquet files.</p>
      <div class="actions">
        <a class="btn primary" href={sampleApp}>Open in Transit Almanac</a>
        <a class="text-action" href="#files">Browse Parquet files</a>
      </div>
    </div>
    <ArchiveFigure showQuery={showSampleQuery} />
  </section>

  <div class="ways">
    <section class="finder" id="files" aria-labelledby="find-title">
      <h2 id="find-title">Find a daily file</h2>
      {#if catalogState === 'loading'}
        <p role="status">Loading the public feed inventory…</p>
      {:else if catalogState === 'error'}
        <p role="alert">The feed inventory couldn’t be loaded.</p>
        <button class="btn" onclick={loadCatalog}>Retry inventory</button>
      {:else if !agencies.length}
        <p>No agencies have published files yet.</p>
      {:else}
        <p class="section-lede">Choose from {plural(totalFeeds, 'feed')} across {plural(agencies.length, 'agency', 'agencies')}. Each file covers one feed on one UTC date.</p>
        <form onsubmit={event => { event.preventDefault(); void findFiles(); }}>
          <div class="control">
            <label for="file-agency">Agency</label>
            <select id="file-agency" value={agencyId} onchange={event => selectAgency(event.currentTarget.value)}>
              {#each agencies as item (item.id)}<option value={item.id}>{item.name}</option>{/each}
            </select>
          </div>
          <div class="control">
            <label for="file-date">Date (UTC)</label>
            <input id="file-date" type="date" required bind:value={date} min={agency?.min} max={agency?.max} oninput={clearFiles} />
          </div>
          <button class="btn" disabled={!date || result.status === 'loading'}>Find files</button>
        </form>
        {#if agency}<p class="range">Available dates · {agency.min} to {agency.max}</p>{/if}
        {#if result.status === 'loading'}
          <p role="status">Checking the daily manifest…</p>
        {:else if result.status === 'error'}
          <p class="banner error" role="alert">The daily manifest couldn’t be read. Select Find files to retry.</p>
        {:else if result.status === 'ready'}
          {#if result.files.length}
            <ul class="downloads" aria-label={`Published files for ${date}`}>
              {#each result.files as file (file.url)}
                {@const system = agency?.feeds.find(feed => feed.base64url === file.feedKey)?.system_name}
                {@const label = `${fileLabels[file.table as ArchiveExample['table']]}${system ? ` · ${system}` : ''}`}
                <li>
                  <div><strong>{label}</strong>
                    <small>{file.bytes !== undefined ? bytes(file.bytes) : ''}{file.rows !== undefined ? ` · ${file.rows.toLocaleString('en-US')} rows` : ''}</small>
                  </div>
                  <div class="file-actions">
                    <a href="#direct-access" onclick={() => showFileQuery(file)} aria-label={`Query ${label} in DuckDB`}>Query</a>
                    <a href={file.url} download aria-label={`Download ${label} Parquet`}>Download</a>
                  </div>
                </li>
              {/each}
            </ul>
          {:else}
            <p role="status">No files were published for this agency on {date}.</p>
          {/if}
        {/if}
      {/if}
    </section>

    <section class="browser" id="web-app" aria-labelledby="browser-title">
      <h2 id="browser-title">Explore in your browser</h2>
      <ol class="steps">
        <li>Open the app to try <strong>{browserSample.name}</strong>, or choose another agency under <strong>Transit Almanac archive</strong>.</li>
        <li>Pick a <strong>local service day</strong> and select <strong>Analyze</strong>. Evening service can cross midnight UTC, so the app may read two daily files.</li>
        <li>Open <strong>Speed map</strong> to see where vehicles slowed. <strong>Data &amp; methods</strong> shows coverage and which schedule matched.</li>
      </ol>
      <p class="browser-note">DuckDB and Rust run as WebAssembly on your device. When a schedule matches, you can compare observed and scheduled service. GPS speeds are available even without a match. Finished days are saved in this browser.</p>
      {#each positionFeeds as feed (feed.base64url)}
        <a class="text-action" href={`${sourceLink}&${new URLSearchParams({feed: feed.base64url})}`}>
          Open {agency?.name}{feed.system_name ? ` · ${feed.system_name}` : ''} in the app
        </a>
      {/each}
    </section>
  </div>

  <ArchiveAccess {example} catalogUrl={archive.catalogUrl} scheduleUrl={archive.scheduleCatalogUrl} bind:tool />

  <section class="publication" aria-labelledby="publication-title">
    <div>
      <h2 id="publication-title">How the archive is built</h2>
      <ol class="steps">
        <li>Collect updates from transit agency feeds every 30 seconds.</li>
        <li>Group each feed’s observations by UTC day.</li>
        <li>Publish daily Parquet files for download and analysis in Transit Almanac.</li>
      </ol>
      <p><a class="text-action" href="https://github.com/MisterClean/gtfsrt-archive">Archiver source on GitHub</a> <span class="repo-access">(private repository)</span></p>
    </div>
    <div class="providers">
      <h3>Data providers and reuse terms</h3>
      <p>The inventory lists the publisher and date range for each feed.</p>
      {#if agencies.length}
        <ul>
          {#each agencies as item (item.id)}
            {@const feed = item.feeds[0]}
            {@const terms = httpsLink(feed.terms)}
            <li><strong>{item.name}</strong>
              {#if terms}<a href={terms} aria-label={`${feed.provider ?? item.name} data terms`}>{feed.provider ?? 'Data terms'}</a>
              {:else}<span>{feed.provider ?? 'See publisher terms'}</span>{/if}
            </li>
          {/each}
        </ul>
      {:else}
        <a href={archive.catalogUrl}>Read the feed inventory</a>
      {/if}
    </div>
  </section>
</main>

<style>
  .masthead { border-bottom: 1px solid var(--rule-strong); }
  .masthead .archive-frame, .brand, nav, .actions, .file-actions { display: flex; align-items: center; }
  .masthead .archive-frame { justify-content: space-between; gap: 12px 24px; min-height: 64px; padding-block: 10px; }
  .brand { gap: 10px; color: var(--ink); font: 800 1.5rem/1 var(--font-display); text-transform: uppercase; text-decoration: none; }
  nav { gap: clamp(12px, 2.4vw, 34px); }
  nav a { padding-block: 8px; font-size: .9rem; font-weight: 550; }
  main { font-size: 1rem; line-height: 1.55; }
  .intro, .ways, .publication { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: clamp(36px, 6vw, 96px); }
  .intro { align-items: center; padding-block: clamp(36px, 5vw, 72px); }
  h1 { font-size: clamp(3.5rem, 5.8vw, 5.4rem); line-height: .97; letter-spacing: -.015em; }
  h1 span { display: block; }
  .intro-copy { max-width: 47ch; margin-top: 18px; font-size: clamp(1.06rem, 1.4vw, 1.25rem); line-height: 1.45; text-wrap: pretty; }
  .actions { flex-wrap: wrap; gap: 10px 22px; margin-top: 22px; }
  .actions .btn { min-height: 42px; padding-inline: 16px; font-size: .9375rem; text-decoration: none; }
  .text-action, .file-actions a { color: var(--copper); font-weight: 600; text-underline-offset: 3px; }
  .ways, .publication, main :global(#direct-access) { border-top: 1px solid var(--rule-strong); padding-block: clamp(28px, 3.5vw, 50px); }
  main :global(h2:not(figcaption h2)) { font-size: clamp(1.8rem, 2.7vw, 2.4rem); }
  main :global(section[id]) { scroll-margin-top: 18px; }
  .section-lede, .finder > p, .publication p { margin-top: 10px; }
  .finder .btn { font-size: .9rem; min-height: 40px; }
  .finder > button, .providers > a { margin-top: 10px; }
  form { display: flex; align-items: end; flex-wrap: wrap; gap: 8px 12px; margin-top: 18px; }
  .control { display: grid; gap: 3px; min-width: 0; }
  .control label { font-size: .875rem; font-weight: 600; }
  .control:first-child { flex: 1 1 152px; }
  .control :is(select, input) { min-height: 40px; min-width: 0; max-width: 100%; width: 100%; padding: 5px 8px; color: var(--ink); background-color: var(--paper); border: 1px solid var(--rule-strong); border-radius: 4px; font: 400 .9375rem var(--font-body); }
  .finder .range, .downloads small { color: var(--muted); font-size: .8125rem; font-variant-numeric: tabular-nums; }
  .downloads { margin-top: 16px; list-style: none; border-top: 1px solid var(--rule); }
  .downloads li, .providers li { display: flex; align-items: center; justify-content: space-between; gap: 10px 18px; border-bottom: 1px solid var(--rule); }
  .downloads li { padding-block: 8px; }
  .downloads li strong, .downloads small { display: block; }
  .downloads strong, .providers strong { font-weight: 600; }
  .file-actions { gap: 14px; font-size: .875rem; }
  .file-actions a { padding-block: 7px; }
  .steps { margin: 14px 0 0 1.4em; }
  .steps li { padding-left: 3px; }
  .steps li + li { margin-top: 7px; }
  .steps li::marker { color: var(--muted); font-weight: 650; font-variant-numeric: tabular-nums; }
  .repo-access { color: var(--muted); font-size: .875rem; }
  .browser-note { margin-block: 14px 8px; color: var(--muted); font-size: .9375rem; }
  .browser > a { display: block; margin-top: 8px; font-size: .9375rem; }
  .publication { grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); }
  .providers h3 { font-size: 1.125rem; }
  .providers p { font-size: .9375rem; }
  .providers ul { list-style: none; margin-top: 14px; border-top: 1px solid var(--rule); }
  .providers li { align-items: baseline; padding-block: 8px; font-size: .875rem; }
  .providers li a, .providers li span { color: var(--muted); text-align: right; }
  .skip { position: absolute; inset: 8px auto auto 8px; z-index: 1; padding: 8px; background: var(--paper); transform: translateY(-160%); }
  .skip:focus { transform: none; }
  @media (max-width: 780px) {
    .intro, .ways, .publication { grid-template-columns: minmax(0, 1fr); gap: 26px; }
    .intro { padding-block: 32px; }
    .intro :global(figure) { width: min(100%, 480px); }
    h1 { font-size: clamp(3.35rem, 9vw, 4.5rem); }
    h1 span { display: inline; }
    .browser { padding-top: 24px; border-top: 1px solid var(--rule); }
  }
  @media (max-width: 450px) {
    .masthead .archive-frame { flex-wrap: wrap; gap: 4px 16px; }
    .brand { font-size: 1.22rem; gap: 5px; }
    .brand img { width: 24px; height: 24px; }
    nav { gap: 12px; }
    nav a { font-size: .8125rem; }
    .actions { gap: 10px 14px; }
    .control:first-child { flex-basis: 100%; }
    .downloads li { gap: 8px; }
    .file-actions { gap: 10px; }
  }
</style>
