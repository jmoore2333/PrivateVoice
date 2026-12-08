<script lang="ts">
  interface Props {
    /** Exit code of the engine process, or null if it was killed by a signal. */
    code: number | null;
    restarting?: boolean;
    /** Why the last restart attempt failed, if it did. */
    restartError?: string | null;
    onRestart?: () => void;
  }

  let { code, restarting = false, restartError = null, onRestart }: Props = $props();
</script>

<div
  class="px-4 py-2 bg-[var(--color-error)]/10 border-b border-[var(--color-error)]/30"
  role="alert"
  data-testid="engine-stopped-banner"
>
  <div class="flex flex-wrap items-center justify-between gap-2 max-w-4xl mx-auto">
    <div class="text-sm">
      <p class="text-[var(--color-error)] font-medium">
        The speech engine stopped unexpectedly{code === null ? '.' : ` (exit code ${code}).`}
      </p>
      <p class="text-xs text-[var(--color-text-secondary)]">
        {#if restarting}
          Restarting the speech engine...
        {:else if restartError}
          {restartError}
        {:else}
          Your text and settings are kept. Restart the engine, then load a model again. The Debug console has the engine's last messages.
        {/if}
      </p>
    </div>
    <button
      class="shrink-0 px-3 py-1.5 rounded-lg text-sm font-medium bg-[var(--color-accent)] text-[var(--color-bg-deep)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed"
      onclick={onRestart}
      disabled={restarting}
    >
      {restarting ? 'Restarting...' : 'Restart engine'}
    </button>
  </div>
</div>
