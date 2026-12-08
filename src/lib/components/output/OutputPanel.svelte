<script lang="ts">
  import WaveformPlayer from '$lib/components/audio/WaveformPlayer.svelte';

  interface Props {
    audioUrl?: string;
    isGenerating?: boolean;
    /** Cancel was pressed and the engine has not stopped yet. */
    isCancelling?: boolean;
    elapsedTime?: number;
    generatingText?: string;
    onRegenerate?: () => void;
    onSave?: () => void;
    onExport?: () => void;
    onCancel?: () => void;
  }

  let {
    audioUrl,
    isGenerating = false,
    isCancelling = false,
    elapsedTime = 0,
    generatingText,
    onRegenerate,
    onSave,
    onExport,
    onCancel,
  }: Props = $props();

  let waveformPlayer = $state<ReturnType<typeof WaveformPlayer>>();

  export function togglePlay() {
    waveformPlayer?.playPause();
  }
</script>

<div class="h-full flex flex-col">
  {#if isGenerating}
    <!-- Generating State -->
    <div class="flex-1 flex flex-col items-center justify-center text-center">
      <div class="w-12 h-12 border-4 border-[var(--color-accent)] border-t-transparent rounded-full animate-spin mb-4"></div>
      <p class="text-lg text-[var(--color-text-primary)] mb-2" aria-live="polite">
        {isCancelling ? 'Stopping...' : 'Generating...'}
      </p>
      <p class="text-2xl font-mono text-[var(--color-accent)]">{elapsedTime.toFixed(1)}s</p>
      {#if generatingText}
        <p class="mt-4 text-sm text-[var(--color-text-muted)] max-w-md truncate px-4">
          "{generatingText}"
        </p>
      {/if}
      {#if onCancel}
        <button
          class="mt-4 px-4 py-2 rounded-lg border border-[var(--color-border-default)] text-sm text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:border-[var(--color-border-strong)] transition-colors disabled:opacity-60 disabled:cursor-wait"
          onclick={onCancel}
          disabled={isCancelling}
        >
          {isCancelling ? 'Stopping...' : 'Cancel'}
        </button>
        {#if isCancelling}
          <p class="mt-2 text-xs text-[var(--color-text-muted)] max-w-sm px-4">
            Waiting for the engine to stop. A take that is almost done may finish first; it is discarded.
          </p>
        {/if}
      {/if}
    </div>

  {:else if audioUrl}
    <!-- Playback State -->
    <div class="flex-1 flex flex-col">
      <div class="flex-1 flex items-center">
        <div class="w-full">
          <WaveformPlayer bind:this={waveformPlayer} {audioUrl} height={120} />
        </div>
      </div>

      <!-- Action Buttons -->
      <div class="flex gap-3 mt-6">
        <button
          class="flex items-center gap-2 px-4 py-2 rounded-lg border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:border-[var(--color-border-strong)] transition-colors"
          onclick={onRegenerate}
        >
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
          Regenerate
        </button>

        <button
          class="flex items-center gap-2 px-4 py-2 rounded-lg border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:border-[var(--color-border-strong)] transition-colors"
          onclick={onSave}
        >
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
          </svg>
          Save
        </button>

        <button
          class="flex items-center gap-2 px-4 py-2 rounded-lg bg-[var(--color-accent)] text-[var(--color-on-accent)] hover:bg-[var(--color-accent-hover)] transition-colors"
          onclick={onExport}
        >
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
          </svg>
          Export
        </button>
      </div>

    </div>

  {:else}
    <!-- Empty State -->
    <div class="flex-1 flex flex-col items-center justify-center text-center">
      <div class="w-24 h-16 rounded-lg bg-[var(--color-bg-elevated)] mb-4 flex items-center justify-center">
        <svg class="w-8 h-8 text-[var(--color-text-muted)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3" />
        </svg>
      </div>
      <p class="text-[var(--color-text-muted)]">Generate audio to preview</p>
    </div>
  {/if}
</div>
