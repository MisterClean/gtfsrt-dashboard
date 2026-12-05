<script lang="ts">
  import {fileLabels, type ArchiveExample} from '../lib/archive-sample';
  import {dateLabel} from '../lib/format';

  let {example, loading, isSample, catalogUrl, scheduleUrl, tool = $bindable('curl')}: {
    example?: ArchiveExample;
    loading: boolean;
    isSample: boolean;
    catalogUrl: string;
    scheduleUrl: string;
    tool: 'curl' | 'sql';
  } = $props();

  const manifest = $derived(example ? `commits/agency=${example.agency}/date=${example.date}/manifest.json` : '');
  const code = $derived(example ? (tool === 'curl' ? downloadCode(example, manifest) : queryCode(example)) : '');
  let copied = $state('');
  let selected = $state('');
  let block = $state<HTMLElement>();

  function downloadCode(example: ArchiveExample, manifest: string) {
    const root = new URL('../../', example.base).href.replace(/\/$/, '');
    const feedFilter = example.feedKey ? ` and (.path | endswith("/base64url=${example.feedKey}/data.parquet"))` : '';
    return `root='${root.replaceAll("'", "'\\''")}'
curl -fsSL "$root/compat/v1/inventory.json" |
  jq -r '.[].agency_id' | sort -u

manifest="$root/compat/v1/${manifest}"
file=$(curl -fsSL "$manifest" | jq -er '
  first(.files[] | select(.table == "${example.table}"${feedFilter}) | .path)') &&
  curl -fL "$root/$file" -o ${example.table}.parquet`;
  }

  function queryCode(example: ArchiveExample) {
    const measure = example.table === 'vehicle_positions' ? 'count(DISTINCT vehicle_id) AS vehicles' : 'count(*) AS published_rows';
    return `INSTALL httpfs;
LOAD httpfs;

SELECT hour(fetch_timestamp AT TIME ZONE 'UTC') AS hour_utc,
       ${measure}
FROM read_parquet(
  '${example.url.replaceAll("'", "''")}'
)
GROUP BY hour_utc
ORDER BY hour_utc;`;
  }

  async function copyCode() {
    const value = code;
    try {
      await navigator.clipboard.writeText(value);
      copied = value;
    } catch {
      if (!block || code !== value) return;
      const range = document.createRange();
      range.selectNodeContents(block);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      selected = value;
    }
  }
</script>

<section id="direct-access" aria-labelledby="direct-title">
  <div class="guide">
    <h2 id="direct-title">Use curl or DuckDB</h2>
    <p>Start with the inventory for agency IDs, feed types and UTC dates. Each agency’s daily manifest lists the immutable Parquet paths, row counts, sizes and SHA-256 checksums.</p>
    <p>Use <strong>curl</strong> with <strong>jq</strong> to download a file, or run the SQL in <strong>DuckDB</strong> to read it over HTTPS. Both work without an API key.</p>
    <ul class="catalog-links">
      <li><a href={catalogUrl}>Feed inventory (JSON)</a></li>
      <li><a href={scheduleUrl}>Schedule versions (JSON)</a></li>
      {#if example}<li><a href={new URL(manifest, example.base).href}>{isSample ? 'Sample' : 'Selected'} day manifest (JSON)</a></li>{/if}
    </ul>
  </div>

  <div class="workbench">
    {#if example}
      <h3>{example.name} <span>· {dateLabel(example.date, {month: 'short', day: 'numeric', year: 'numeric'})} UTC</span></h3>
      <p class="file-type">{isSample ? 'Chart sample · ' : ''}{fileLabels[example.table]}{example.system ? ` · ${example.system}` : ''}</p>
      <div class="tools">
        <div class="seg" role="group" aria-label="Example language">
          <button aria-pressed={tool === 'curl'} onclick={() => tool = 'curl'}>curl + jq</button>
          <button aria-pressed={tool === 'sql'} onclick={() => tool = 'sql'}>DuckDB SQL</button>
        </div>
        <button class="copy btn small" onclick={copyCode} aria-label="Copy example code">Copy code</button>
      </div>
      <pre><code bind:this={block}>{code}</code></pre>
      <p class="hint" aria-live="polite">{#if copied === code}Copied to clipboard.
        {:else if selected === code}Code selected. Use your device’s copy command.
        {:else if tool === 'curl'}The download saves <code>{example.table}.parquet</code> in your current directory.
        {:else if example.table === 'vehicle_positions'}The query counts distinct vehicle IDs observed in each UTC hour.
        {:else}The query counts published {fileLabels[example.table].toLowerCase()} rows in each UTC hour.{/if}</p>
    {:else if loading}
      <p class="hint" role="status">Checking for files to use in the code examples…</p>
    {:else}
      <p class="hint"><a href="#files">Find a daily file</a> to generate curl and DuckDB examples.</p>
    {/if}
  </div>
</section>

<style>
  section { display: grid; grid-template-columns: minmax(230px, .78fr) minmax(0, 1.52fr); gap: clamp(30px, 5vw, 76px); }
  .guide p { margin-top: 12px; }
  .catalog-links { display: grid; gap: 7px; list-style: none; margin-top: 18px; }
  .catalog-links a, .hint a { color: var(--copper); font-weight: 550; }
  .workbench { min-width: 0; }
  h3 { font-size: 1.05rem; }
  h3 span, .file-type, .hint { color: var(--muted); }
  h3 span { font-weight: 450; white-space: nowrap; }
  .file-type, .hint { font-size: .875rem; }
  .file-type { margin: 2px 0 12px; }
  .tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 14px; padding-block: 8px; border-top: 1px solid var(--rule-strong); }
  .seg button, .copy { min-height: 32px; font-size: .875rem; }
  pre { margin: 0; padding: 16px 18px; background: var(--surface); border-block: 1px solid var(--rule); white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 2; font: .825rem/1.6 var(--font-mono); }
  code { font-size: .825rem; line-height: 1.6; }
  .hint { margin-top: 8px; }
  @media (max-width: 780px) {
    section { grid-template-columns: minmax(0, 1fr); gap: 24px; }
    pre { padding: 12px; }
  }
</style>
