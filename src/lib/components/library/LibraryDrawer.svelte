<script lang="ts">
  import { libraryStore, type LibraryItem as LibraryItemType } from '$lib/stores/libraryStore.svelte';
  import { settingsStore } from '$lib/stores/settingsStore.svelte';
  import { modalDialog } from '$lib/actions/modalDialog';
  import { saveBlobAs, audioExtension, audioFilter } from '$lib/utils/exportFile';
  import LibraryItem from './LibraryItem.svelte';

  interface Props {
    isOpen: boolean;
    onClose: () => void;
    onUseVoice?: (voiceId: string) => void;
    onEditItem?: (itemId: string) => void;
  }

  let { isOpen, onClose, onUseVoice, onEditItem }: Props = $props();

  let activeTab = $state<'recent' | 'voices' | 'audio'>('recent');
  let searchQuery = $state('');

  const recentItems = $derived(libraryStore.recent);
  const savedVoices = $derived(
    libraryStore.saved.filter(item => item.type === 'clone' || item.type === 'design')
  );
  const savedAudio = $derived(
    libraryStore.saved.filter(item => item.type === 'audio')
  );

  /** Result of the last export or delete, shown above the list. */
  let notice = $state<{ message: string; type: 'success' | 'error' } | null>(null);

  function safeFileName(name: string): string {
    const cleaned = name
      .normalize('NFC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 80);
    return cleaned || 'privatevoice';
  }

  async function exportItem(item: LibraryItemType) {
    notice = null;
    try {
      const blob = await libraryStore.getAudioBlob(item.id);
      if (!blob) {
        notice = { message: `The audio for “${item.name}” could not be found.`, type: 'error' };
        return;
      }
      const ext = audioExtension(blob);
      const outcome = await saveBlobAs(
        blob,
        `${safeFileName(item.name)}.${ext}`,
        audioFilter(ext),
        settingsStore.state.exportFolder
      );
      if (outcome === 'saved') notice = { message: `Exported “${item.name}”.`, type: 'success' };
    } catch (e) {
      notice = {
        message: `Export failed: ${e instanceof Error ? e.message : String(e)}`,
        type: 'error',
      };
    }
  }

  async function deleteItem(item: LibraryItemType) {
    notice = null;
    const result = await libraryStore.removeFromLibrary(item.id);
    if (!result.ok) notice = { message: `Delete failed: ${result.error}`, type: 'error' };
  }

  const filteredItems = $derived.by(() => {
    let items = activeTab === 'recent' ? recentItems
      : activeTab === 'voices' ? savedVoices
      : savedAudio;

    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      items = items.filter(item =>
        item.name.toLowerCase().includes(query) ||
        item.comment?.toLowerCase().includes(query) ||
        item.tags?.some(tag => tag.toLowerCase().includes(query))
      );
    }

    return items;
  });
</script>

{#if isOpen}
  <!-- Backdrop -->
  <button
    class="fixed inset-0 bg-black/50 z-40"
    tabindex="-1"
    aria-label="Close library"
    onclick={onClose}
  ></button>

  <!-- Drawer -->
  <div
    class="fixed inset-x-0 bottom-0 h-[70vh] bg-[var(--color-bg-surface)] border-t border-[var(--color-border-default)] rounded-t-2xl z-50 flex flex-col animate-slideUp"
    role="dialog"
    aria-modal="true"
    aria-labelledby="library-title"
    use:modalDialog={{ onClose }}
  >
    <!-- Header -->
    <div class="flex items-center justify-between px-6 py-4 border-b border-[var(--color-border-subtle)]">
      <h2 id="library-title" class="text-lg font-semibold text-[var(--color-text-primary)]">Voice Library</h2>
      <button
        class="p-2 rounded-lg text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]"
        onclick={onClose}
        aria-label="Close drawer"
      >
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Tabs and Search -->
    <div class="flex items-center justify-between px-6 py-3 border-b border-[var(--color-border-subtle)]">
      <div class="flex gap-1 bg-[var(--color-bg-deep)] rounded-lg p-1">
        <button
          class="px-4 py-1.5 text-sm rounded-md transition-colors
            {activeTab === 'recent' ? 'bg-[var(--color-bg-elevated)] text-[var(--color-text-primary)]' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]'}"
          onclick={() => activeTab = 'recent'}
        >
          Recent
        </button>
        <button
          class="px-4 py-1.5 text-sm rounded-md transition-colors
            {activeTab === 'voices' ? 'bg-[var(--color-bg-elevated)] text-[var(--color-text-primary)]' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]'}"
          onclick={() => activeTab = 'voices'}
        >
          Saved Voices ({savedVoices.length})
        </button>
        <button
          class="px-4 py-1.5 text-sm rounded-md transition-colors
            {activeTab === 'audio' ? 'bg-[var(--color-bg-elevated)] text-[var(--color-text-primary)]' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]'}"
          onclick={() => activeTab = 'audio'}
        >
          Audio ({savedAudio.length})
        </button>
      </div>

      <div class="relative">
        <input
          type="text"
          aria-label="Search library"
          bind:value={searchQuery}
          placeholder="Search..."
          class="w-48 pl-9 pr-4 py-2 rounded-lg bg-[var(--color-bg-elevated)] border border-[var(--color-border-default)] text-sm text-[var(--color-text-primary)] placeholder-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-accent)]"
        />
        <svg class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--color-text-muted)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
      </div>
    </div>

    <!-- Content -->
    <div class="flex-1 overflow-y-auto p-6">
      {#if libraryStore.loadError}
        <p class="mb-3 text-sm text-[var(--color-error)]" role="alert">{libraryStore.loadError}</p>
      {/if}
      {#if notice}
        <p
          class="mb-3 text-sm {notice.type === 'error' ? 'text-[var(--color-error)]' : 'text-[var(--color-success)]'}"
          role={notice.type === 'error' ? 'alert' : 'status'}
        >
          {notice.message}
        </p>
      {/if}
      {#if filteredItems.length > 0}
        <div class="space-y-2">
          {#each filteredItems as item (item.id)}
            <LibraryItem
              {item}
              loadAudio={() => libraryStore.ensureAudioUrl(item.id)}
              onUse={() => onUseVoice?.(item.id)}
              onEdit={() => onEditItem?.(item.id)}
              onExport={() => exportItem(item)}
              onDelete={() => deleteItem(item)}
            />
          {/each}
        </div>
      {:else}
        <div class="flex flex-col items-center justify-center h-full text-center">
          <svg class="w-12 h-12 text-[var(--color-text-muted)] mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
          </svg>
          <p class="text-[var(--color-text-muted)]">
            {#if searchQuery}
              No items match your search
            {:else if activeTab === 'recent'}
              No recent generations yet
            {:else if activeTab === 'voices'}
              No saved voices yet
            {:else}
              No saved audio yet
            {/if}
          </p>
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  @keyframes slideUp {
    from { transform: translateY(100%); }
    to { transform: translateY(0); }
  }

  .animate-slideUp {
    animation: slideUp 0.3s ease-out;
  }
</style>
