/**
 * Voice Library Store - Two-tier storage for voice generations.
 *
 * Recent cache: the last N generations, in memory for this session only. Each
 * entry owns its own Blob and object URL; nothing outside the store revokes
 * them, and the store revokes them when the entry is evicted or removed.
 *
 * Persistent library (Tauri FS plugin, under {appData}/library/):
 *   - Audio: {id}.wav, read lazily (on play, export or reuse), never at launch
 *   - Reference recording of a clone: {id}.ref.wav
 *   - Index: index.json, written crash-safely. The new index goes to
 *     index.json.tmp and is renamed over index.json, and the previous good
 *     index is kept as index.json.bak. An index that cannot be read is never
 *     overwritten: the store recovers from the backup, or stops writing and
 *     says so.
 *
 * Outside the desktop app (browser dev mode, unit tests) metadata falls back
 * to localStorage.
 */

import { isTauri } from '$lib/utils/tauri';
import { blobToBytes } from '$lib/utils/blob';

export type LibraryItemType = 'audio' | 'clone' | 'design';

export interface LibraryItemMetadata {
  speaker?: string;
  language?: string;
  referenceText?: string;
  voiceDescription?: string;
  modelId?: string;
  /** True when {id}.ref.wav was stored — the item is reusable as a voice. */
  hasReferenceAudio?: boolean;
  /** Cloned in x-vector-only mode, so it has no reference transcript. */
  lowQualityMode?: boolean;
}

export interface LibraryItem {
  id: string;
  type: LibraryItemType;
  name: string;
  /**
   * Object URL for playback. Empty for a saved item whose audio has not been
   * read yet; call libraryStore.ensureAudioUrl(id) to load it.
   */
  audioUrl: string;
  createdAt: Date;
  comment?: string;
  tags?: string[];
  metadata?: LibraryItemMetadata;
}

// Serialized form for index.json (no audioUrl, dates as ISO strings)
interface StoredItem {
  id: string;
  type: LibraryItemType;
  name: string;
  createdAt: string;
  comment?: string;
  tags?: string[];
  metadata?: LibraryItemMetadata;
}

export type LibraryResult = { ok: true } | { ok: false; error: string };

const STORAGE_KEY = 'privatevoice-library';
const LIBRARY_DIR = 'library';
const INDEX_FILE = 'library/index.json';
const INDEX_TMP = 'library/index.json.tmp';
const INDEX_BAK = 'library/index.json.bak';
const MAX_RECENT_DEFAULT = 10;
const RENAME_RETRY_DELAY_MS = 150;

export const LIBRARY_READ_ONLY_MESSAGE =
  'The library is read-only because its index could not be read. Nothing was changed.';

type FsModule = typeof import('@tauri-apps/plugin-fs');

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** An index is usable only if every entry can be tied to its files. */
function parseIndex(text: string): StoredItem[] | null {
  try {
    const data: unknown = JSON.parse(text);
    if (!Array.isArray(data)) return null;
    const wellFormed = data.every(
      (entry) =>
        !!entry &&
        typeof entry === 'object' &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        (entry as { id: string }).id.length > 0
    );
    return wellFormed ? (data as StoredItem[]) : null;
  } catch {
    return null;
  }
}

type IndexFileRead =
  | { kind: 'missing' }
  | { kind: 'ok'; items: StoredItem[]; text: string }
  | { kind: 'bad'; error: string };

async function readIndexFile(fs: FsModule, path: string): Promise<IndexFileRead> {
  const opts = { baseDir: fs.BaseDirectory.AppData };
  let present: boolean;
  try {
    // A failing exists() is NOT "no library": treating it as empty is how a
    // permission problem used to let the next save erase the real index.
    present = !!(await fs.exists(path, opts));
  } catch (e) {
    return { kind: 'bad', error: errorText(e) };
  }
  if (!present) return { kind: 'missing' };

  let text: string;
  try {
    text = await fs.readTextFile(path, opts);
  } catch (e) {
    return { kind: 'bad', error: errorText(e) };
  }
  const items = parseIndex(text);
  return items
    ? { kind: 'ok', items, text }
    : { kind: 'bad', error: `${path} is damaged (not a valid library index)` };
}

type IndexRead =
  | { kind: 'missing' }
  | { kind: 'ok'; items: StoredItem[]; text: string; restoredFromBackup: boolean; mainDamaged: boolean }
  | { kind: 'unreadable'; error: string };

async function readIndex(fs: FsModule): Promise<IndexRead> {
  const main = await readIndexFile(fs, INDEX_FILE);
  if (main.kind === 'ok') {
    return { kind: 'ok', items: main.items, text: main.text, restoredFromBackup: false, mainDamaged: false };
  }

  const backup = await readIndexFile(fs, INDEX_BAK);
  if (backup.kind === 'ok') {
    return {
      kind: 'ok',
      items: backup.items,
      text: backup.text,
      restoredFromBackup: true,
      mainDamaged: main.kind === 'bad',
    };
  }
  if (main.kind === 'missing' && backup.kind === 'missing') return { kind: 'missing' };
  return { kind: 'unreadable', error: main.kind === 'bad' ? main.error : (backup as { error: string }).error };
}

/**
 * Replace index.json without ever leaving it truncated.
 *
 * plugin-fs writeTextFile opens with truncate and then writes, so writing
 * index.json in place loses the whole library to a crash, a kill or a failed
 * write in between. Write a temp file, keep the previous good index as .bak,
 * then rename the temp file over index.json (rename replaces atomically on
 * APFS, ext4 and NTFS). Errors propagate so the caller can roll back and tell
 * the user.
 */
async function writeIndexAtomic(fs: FsModule, text: string, previousText: string | null) {
  const opts = { baseDir: fs.BaseDirectory.AppData };
  await fs.writeTextFile(INDEX_TMP, text, opts);

  if (previousText !== null) {
    try {
      await fs.writeTextFile(INDEX_BAK, previousText, opts);
    } catch (e) {
      // index.json itself is still intact; a stale backup is not worth failing the save.
      console.warn('Could not refresh the library index backup:', e);
    }
  }

  const renameOpts = {
    oldPathBaseDir: fs.BaseDirectory.AppData,
    newPathBaseDir: fs.BaseDirectory.AppData,
  };
  try {
    await fs.rename(INDEX_TMP, INDEX_FILE, renameOpts);
  } catch {
    // Windows antivirus can hold the target for a moment. Retry once.
    await sleep(RENAME_RETRY_DELAY_MS);
    await fs.rename(INDEX_TMP, INDEX_FILE, renameOpts);
  }
}

const audioFileName = (id: string) => `${LIBRARY_DIR}/${id}.wav`;
const refFileName = (id: string) => `${LIBRARY_DIR}/${id}.ref.wav`;

/** Guess the container from the first bytes; saved files are named .wav whatever they hold. */
function sniffAudioType(bytes: Uint8Array): string {
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return 'audio/wav';
  }
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return 'audio/mpeg'; // ID3 tag
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    return 'audio/mpeg'; // MPEG frame sync
  }
  return 'audio/wav';
}

async function existsQuietly(fs: FsModule, path: string): Promise<boolean | null> {
  try {
    return !!(await fs.exists(path, { baseDir: fs.BaseDirectory.AppData }));
  } catch {
    return null; // unknown
  }
}

async function removeIfPresent(fs: FsModule, path: string): Promise<void> {
  try {
    const opts = { baseDir: fs.BaseDirectory.AppData };
    if (await fs.exists(path, opts)) {
      await fs.remove(path, opts);
    }
  } catch (e) {
    console.error(`Failed to remove ${path}:`, e);
  }
}

async function readBlob(fs: FsModule, path: string): Promise<Blob | null> {
  try {
    const opts = { baseDir: fs.BaseDirectory.AppData };
    if (!(await fs.exists(path, opts))) return null;
    const data = await fs.readFile(path, opts);
    return new Blob([data as BlobPart], { type: sniffAudioType(data) });
  } catch (e) {
    console.error(`Failed to read ${path}:`, e);
    return null;
  }
}

async function writeBlob(fs: FsModule, path: string, blob: Blob): Promise<void> {
  await fs.writeFile(path, await blobToBytes(blob), { baseDir: fs.BaseDirectory.AppData });
}

function toStored({ audioUrl: _url, createdAt, ...rest }: LibraryItem): StoredItem {
  return { ...rest, createdAt: createdAt.toISOString() };
}

function revokeIfBlobUrl(url: string | undefined) {
  if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
}

export function createLibraryStore() {
  let recent = $state<LibraryItem[]>([]);
  let saved = $state<LibraryItem[]>([]);
  let maxRecent = $state(MAX_RECENT_DEFAULT);
  let useTauriFs = $state(false);
  let initialized = $state(false);
  /** Set when the index cannot be read; all writes are refused while set. */
  let loadError = $state<string | null>(null);
  /** Set when index.json was unusable and the backup copy was loaded instead. */
  let restoredFromBackup = $state(false);

  let fsModule: FsModule | null = null;
  /** Text of the index as last read or written; becomes index.json.bak on the next write. */
  let lastGoodIndexText: string | null = null;
  /**
   * Index entries whose audio file is missing. Hidden from the UI, but written
   * back so their metadata is not destroyed by the next save.
   */
  let hiddenEntries: StoredItem[] = [];

  // Blobs owned by Recent entries, keyed by id (each has its own object URL).
  const recentBlobs = new Map<string, Blob>();

  // Reference recordings held for the session, so a voice saved during this run
  // is reusable even where Tauri FS is unavailable (dev browser, tests).
  const referenceBlobs = new Map<string, Blob>();

  // Helper to safely access localStorage
  function getStorage(): Storage | null {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage;
      }
    } catch {
      // localStorage not available (e.g., in tests or restricted environments)
    }
    return null;
  }

  // Load saved items from localStorage (fallback)
  function loadFromLocalStorage() {
    const storage = getStorage();
    if (storage) {
      const stored = storage.getItem(STORAGE_KEY);
      if (stored) {
        try {
          const data = JSON.parse(stored);
          saved = (data.saved || []).map((item: StoredItem) => ({
            ...item,
            audioUrl: '', // Audio URLs don't survive restart in localStorage mode
            // Neither does reference audio — localStorage holds no blobs — so the
            // flag would claim a reusable voice that cannot be delivered.
            metadata: item.metadata
              ? { ...item.metadata, hasReferenceAudio: undefined }
              : undefined,
            createdAt: new Date(item.createdAt),
          }));
        } catch (e) {
          console.error('Failed to load library from localStorage:', e);
        }
      }
    }
  }

  // Persist to localStorage (fallback — metadata only, no audio)
  function persistToLocalStorage() {
    const storage = getStorage();
    if (storage) {
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify({ saved: saved.map(toStored) }));
      } catch (e) {
        console.warn('Library save to localStorage failed (storage full?):', e);
      }
    }
  }

  async function loadFromDisk(fs: FsModule) {
    const opts = { baseDir: fs.BaseDirectory.AppData };
    if (!(await fs.exists(LIBRARY_DIR, opts))) {
      await fs.mkdir(LIBRARY_DIR, { ...opts, recursive: true });
    }

    const result = await readIndex(fs);
    if (result.kind === 'unreadable') {
      loadError = result.error;
      console.error('Library index could not be read; refusing to overwrite it:', result.error);
      return;
    }
    if (result.kind === 'missing') {
      lastGoodIndexText = null;
      return;
    }

    lastGoodIndexText = result.text;
    if (result.restoredFromBackup) {
      restoredFromBackup = true;
      console.warn('Library index was unusable; loaded index.json.bak instead.');
      if (result.mainDamaged) {
        // Keep the damaged file for manual recovery before any save replaces it.
        try {
          await fs.rename(INDEX_FILE, `${LIBRARY_DIR}/index.damaged-${Date.now()}.json`, {
            oldPathBaseDir: fs.BaseDirectory.AppData,
            newPathBaseDir: fs.BaseDirectory.AppData,
          });
        } catch (e) {
          console.warn('Could not set the damaged library index aside:', e);
        }
      }
    }

    const visible: LibraryItem[] = [];
    const hidden: StoredItem[] = [];
    for (const stored of result.items) {
      // Existence only; the bytes are read when the item is played or used.
      // An unknown answer keeps the item: hiding it on a transient error would
      // look like data loss.
      const hasAudio = await existsQuietly(fs, audioFileName(stored.id));
      if (hasAudio === false) {
        hidden.push(stored);
        continue;
      }
      // Verify rather than trust: the flag lives in index.json but the bytes
      // live on disk, and an item that claims a voice it can't deliver is
      // exactly the failure issue #11 removed.
      const hasReference =
        !!stored.metadata?.hasReferenceAudio && (await existsQuietly(fs, refFileName(stored.id))) === true;

      visible.push({
        ...stored,
        name: stored.name ?? '',
        audioUrl: '',
        metadata: stored.metadata
          ? { ...stored.metadata, hasReferenceAudio: hasReference || undefined }
          : undefined,
        createdAt: new Date(stored.createdAt),
      });
    }
    if (hidden.length > 0) {
      console.warn(`${hidden.length} library item(s) hidden because their audio file is missing`);
    }
    hiddenEntries = hidden;
    saved = visible;
  }

  // Initialize: Tauri FS inside the app, localStorage in a plain browser.
  async function init() {
    if (initialized) return;
    loadError = null;
    restoredFromBackup = false;
    hiddenEntries = [];

    if (isTauri()) {
      useTauriFs = true;
      try {
        fsModule = await import('@tauri-apps/plugin-fs');
        await loadFromDisk(fsModule);
      } catch (e) {
        // Inside the app a failing FS is an error, not a reason to silently
        // switch to metadata-only storage (which used to report "Saved" while
        // the audio was never written).
        loadError = errorText(e);
        console.error('Library could not be opened:', e);
      }
    } else {
      useTauriFs = false;
      loadFromLocalStorage();
    }

    initialized = true;
  }

  /** Write the current saved list. Throws on failure; callers roll back. */
  async function persist(): Promise<void> {
    if (loadError) throw new Error(LIBRARY_READ_ONLY_MESSAGE);
    if (useTauriFs) {
      if (!fsModule) throw new Error('Library storage is not available');
      const text = JSON.stringify([...saved.map(toStored), ...hiddenEntries], null, 2);
      await writeIndexAtomic(fsModule, text, lastGoodIndexText);
      lastGoodIndexText = text;
    } else {
      persistToLocalStorage();
    }
  }

  function evictRecent(item: LibraryItem) {
    revokeIfBlobUrl(item.audioUrl);
    recentBlobs.delete(item.id);
  }

  function trimRecent() {
    if (recent.length <= maxRecent) return;
    const kept = recent.slice(0, maxRecent);
    for (const item of recent.slice(maxRecent)) evictRecent(item);
    recent = kept;
  }

  // Start initialization
  const ready = init();

  return {
    get recent() { return recent; },
    get saved() { return saved; },
    get maxRecent() { return maxRecent; },
    get initialized() { return initialized; },
    /** Why the library is read-only, or null when it is writable. */
    get loadError() { return loadError; },
    /** True when index.json was unusable and its backup was loaded. */
    get restoredFromBackup() { return restoredFromBackup; },
    /** Resolves when the initial load has finished. */
    ready,

    /** Re-read the persisted library from disk/localStorage. */
    async reload() {
      initialized = false;
      await init();
    },

    dismissRestoreNotice() {
      restoredFromBackup = false;
    },

    /**
     * Set an unreadable index aside (renamed, not deleted) and start a new,
     * empty one, so the library becomes writable again.
     */
    async resetDamagedIndex(): Promise<LibraryResult> {
      if (!loadError) return { ok: true };
      if (!useTauriFs || !fsModule) {
        loadError = null;
        return { ok: true };
      }
      const fs = fsModule;
      try {
        if (await fs.exists(INDEX_FILE, { baseDir: fs.BaseDirectory.AppData })) {
          await fs.rename(INDEX_FILE, `${LIBRARY_DIR}/index.damaged-${Date.now()}.json`, {
            oldPathBaseDir: fs.BaseDirectory.AppData,
            newPathBaseDir: fs.BaseDirectory.AppData,
          });
        }
      } catch (e) {
        return { ok: false, error: errorText(e) };
      }
      loadError = null;
      lastGoodIndexText = null;
      hiddenEntries = [];
      saved = [];
      return { ok: true };
    },

    setMaxRecent(value: number) {
      maxRecent = Math.max(1, Math.floor(value) || MAX_RECENT_DEFAULT);
      trimRecent();
    },

    /**
     * Add a generation to Recent. Pass the audio Blob: the entry gets its own
     * object URL, so revoking the output player's URL (next generation, mode
     * switch) cannot break it. Without a Blob the given audioUrl is adopted and
     * will be revoked when the entry is evicted.
     */
    addToRecent(item: LibraryItem, audioBlob?: Blob) {
      const entry = audioBlob ? { ...item, audioUrl: URL.createObjectURL(audioBlob) } : item;
      if (audioBlob) recentBlobs.set(entry.id, audioBlob);
      recent = [entry, ...recent];
      trimRecent();
    },

    async saveToLibrary(
      item: LibraryItem,
      audioBlob?: Blob,
      referenceBlob?: Blob
    ): Promise<LibraryResult> {
      if (loadError) return { ok: false, error: LIBRARY_READ_ONLY_MESSAGE };

      let audioWritten = false;
      let referenceWritten = false;
      if (useTauriFs && audioBlob) {
        // Write audio file first, then update index. If audio write fails,
        // we don't update the index (prevents orphaned metadata).
        try {
          await writeBlob(fsModule!, audioFileName(item.id), audioBlob);
          audioWritten = true;
        } catch (e) {
          const msg = errorText(e);
          console.error(`Failed to save audio for ${item.id}:`, msg);
          return { ok: false, error: msg };
        }
      } else if (!useTauriFs) {
        // localStorage fallback — save metadata only (no audio persistence across restarts)
        console.warn('Tauri FS not available, saving metadata only');
      }

      // The saved entry owns its own URL, independent of the output player's.
      // Without a Blob the caller's URL is adopted (and revoked on removal).
      let entry: LibraryItem = audioBlob
        ? { ...item, audioUrl: URL.createObjectURL(audioBlob) }
        : item;

      if (referenceBlob) {
        // Only claim a reusable voice if the reference is actually retrievable:
        // persisted to disk, or held in memory for the rest of this session.
        let reusable = true;
        if (useTauriFs) {
          try {
            await writeBlob(fsModule!, refFileName(item.id), referenceBlob);
            referenceWritten = true;
          } catch (e) {
            // The clip itself saved fine — don't fail the whole save — but the
            // voice is not reusable after restart, so don't advertise it as one.
            console.error(`Failed to save reference audio for ${item.id}:`, e);
            reusable = false;
          }
        }
        referenceBlobs.set(item.id, referenceBlob);
        if (reusable) {
          entry = { ...entry, metadata: { ...entry.metadata, hasReferenceAudio: true } };
        }
      }

      const previous = saved;
      saved = [entry, ...saved];
      try {
        await persist();
      } catch (e) {
        // The index did not change, so undo everything this save did.
        saved = previous;
        if (audioBlob) revokeIfBlobUrl(entry.audioUrl);
        referenceBlobs.delete(item.id);
        if (fsModule && audioWritten) await removeIfPresent(fsModule, audioFileName(item.id));
        if (fsModule && referenceWritten) await removeIfPresent(fsModule, refFileName(item.id));
        const msg = errorText(e);
        console.error('Failed to update the library index:', msg);
        return { ok: false, error: msg };
      }
      return { ok: true };
    },

    /**
     * Playback URL for an item, reading a saved item's audio from disk on
     * first use. Null if the audio is gone.
     */
    async ensureAudioUrl(id: string): Promise<string | null> {
      const inRecent = recent.find((i) => i.id === id);
      if (inRecent) return inRecent.audioUrl || null;

      const item = saved.find((i) => i.id === id);
      if (!item) return null;
      if (item.audioUrl) return item.audioUrl;
      if (!useTauriFs || !fsModule) return null;

      const blob = await readBlob(fsModule, audioFileName(id));
      if (!blob) return null;
      // Another caller may have loaded it while we were reading.
      const current = saved.find((i) => i.id === id);
      if (!current) return null;
      if (current.audioUrl) return current.audioUrl;
      const url = URL.createObjectURL(blob);
      saved = saved.map((i) => (i.id === id ? { ...i, audioUrl: url } : i));
      return url;
    },

    /** The audio bytes of an item (for export), or null if unavailable. */
    async getAudioBlob(id: string): Promise<Blob | null> {
      const fromRecent = recentBlobs.get(id);
      if (fromRecent) return fromRecent;
      const item = saved.find((i) => i.id === id);
      if (!item || !useTauriFs || !fsModule) return null;
      return readBlob(fsModule, audioFileName(id));
    },

    /** The recording a saved clone was made from, or null if it wasn't stored. */
    async getReferenceBlob(id: string): Promise<Blob | null> {
      const cached = referenceBlobs.get(id);
      if (cached) return cached;
      if (!useTauriFs || !fsModule) return null;

      const blob = await readBlob(fsModule, refFileName(id));
      if (blob) referenceBlobs.set(id, blob);
      return blob;
    },

    /** Remove an item from Recent or from the saved library. */
    async removeFromLibrary(id: string): Promise<LibraryResult> {
      const recentItem = recent.find((i) => i.id === id);
      if (recentItem) {
        evictRecent(recentItem);
        recent = recent.filter((i) => i.id !== id);
      }

      const item = saved.find((i) => i.id === id);
      if (!item) return { ok: true };
      if (loadError) return { ok: false, error: LIBRARY_READ_ONLY_MESSAGE };

      const previous = saved;
      saved = saved.filter((i) => i.id !== id);
      try {
        await persist();
      } catch (e) {
        saved = previous;
        return { ok: false, error: errorText(e) };
      }

      // The index no longer refers to the files, so removing them now cannot
      // leave an entry pointing at nothing. A failed removal only orphans a file.
      revokeIfBlobUrl(item.audioUrl);
      referenceBlobs.delete(id);
      if (useTauriFs && fsModule) {
        await removeIfPresent(fsModule, audioFileName(id));
        await removeIfPresent(fsModule, refFileName(id));
      }
      return { ok: true };
    },

    /** Update an item in Recent or in the saved library (e.g. rename). */
    async updateItem(id: string, updates: Partial<LibraryItem>): Promise<LibraryResult> {
      // Never let an update swap the identity or the owned URL.
      const { id: _id, audioUrl: _url, ...safe } = updates;
      recent = recent.map((i) => (i.id === id ? { ...i, ...safe } : i));

      if (!saved.some((i) => i.id === id)) return { ok: true };
      if (loadError) return { ok: false, error: LIBRARY_READ_ONLY_MESSAGE };

      const previous = saved;
      saved = saved.map((i) => (i.id === id ? { ...i, ...safe } : i));
      try {
        await persist();
      } catch (e) {
        saved = previous;
        return { ok: false, error: errorText(e) };
      }
      return { ok: true };
    },

    clearRecent() {
      for (const item of recent) evictRecent(item);
      recent = [];
    },

    async clearAll() {
      for (const item of [...recent, ...saved]) {
        revokeIfBlobUrl(item.audioUrl);
      }
      recentBlobs.clear();

      if (useTauriFs && fsModule && !loadError) {
        const fs = fsModule;
        for (const item of [...saved, ...hiddenEntries]) {
          await removeIfPresent(fs, audioFileName(item.id));
          await removeIfPresent(fs, refFileName(item.id));
        }
        hiddenEntries = [];
        saved = [];
        await persist();
      }
      referenceBlobs.clear();

      recent = [];
      saved = [];

      const storage = getStorage();
      if (storage) {
        storage.removeItem(STORAGE_KEY);
      }
    },
  };
}

export const libraryStore = createLibraryStore();
