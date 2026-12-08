<script lang="ts">
  import ProgressBar from "$lib/components/ui/ProgressBar.svelte";
  import Spinner from "$lib/components/ui/Spinner.svelte";
  import type { ModelDownloadState } from "$lib/stores/ttsStore.svelte";

  interface Props {
    modelLabel: string;
    download: ModelDownloadState | null;
  }

  let { modelLabel, download }: Props = $props();

  // A cached model reports no download, so it shows "Loading" without a bar.
  const downloading = $derived(
    download !== null && download.status === "downloading" && download.total > 0
  );
  const percent = $derived(
    downloading && download ? Math.min(100, (download.done / download.total) * 100) : 0
  );

  function formatBytes(bytes: number): string {
    if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  }

  function formatEta(seconds: number): string {
    if (seconds < 60) return `${Math.ceil(seconds)} s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  }
</script>

<div
  class="px-4 py-2 bg-[var(--color-accent)]/10 border-b border-[var(--color-accent)]/30"
  role="status"
  aria-live="polite"
  data-testid="model-load-banner"
>
  <div class="max-w-4xl mx-auto space-y-1.5">
    <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
      <span class="flex items-center gap-2 text-[var(--color-text-primary)]">
        <Spinner size="sm" />
        {downloading ? `Downloading ${modelLabel}` : `Loading ${modelLabel}...`}
      </span>
      {#if downloading && download}
        <span class="text-xs font-mono tabular-nums text-[var(--color-text-secondary)]" data-testid="model-download-stats">
          {#if download.exactBytes}
            {formatBytes(download.done)} of {formatBytes(download.total)}
            {#if download.bytesPerSecond > 0}
              · {formatBytes(download.bytesPerSecond)}/s
            {/if}
            {#if download.etaSeconds > 0}
              · about {formatEta(download.etaSeconds)} left
            {/if}
          {:else}
            {Math.round(percent)}%
          {/if}
        </span>
      {/if}
    </div>
    {#if downloading}
      <ProgressBar value={percent} />
    {:else}
      <p class="text-xs text-[var(--color-text-muted)]">
        A model is downloaded once, the first time it is loaded (about 2.5 GB for 0.6B, 4.5 GB for 1.7B). Later loads read it from disk.
      </p>
    {/if}
  </div>
</div>
