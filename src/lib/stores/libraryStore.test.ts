import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';

// ──────────────────────────────────────────────────────────────────────────────
// Mock @tauri-apps/plugin-fs BEFORE importing the store
// ──────────────────────────────────────────────────────────────────────────────

// In-memory filesystem for Tauri FS mock
let mockFs: Record<string, string | Uint8Array> = {};
let tauriAvailable = false;

const fsMock = {
  BaseDirectory: { AppData: 1 },
  exists: vi.fn(async (path: string) => {
    return path in mockFs;
  }),
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async (path: string) => {
    if (path in mockFs) return mockFs[path] as string;
    throw new Error(`File not found: ${path}`);
  }),
  writeTextFile: vi.fn(async (path: string, content: string) => {
    mockFs[path] = content;
  }),
  readFile: vi.fn(async (path: string) => {
    if (path in mockFs) return mockFs[path] as Uint8Array;
    throw new Error(`File not found: ${path}`);
  }),
  writeFile: vi.fn(async (path: string, data: Uint8Array) => {
    mockFs[path] = data;
  }),
  remove: vi.fn(async (path: string) => {
    delete mockFs[path];
  }),
  rename: vi.fn(async (from: string, to: string) => {
    if (!(from in mockFs)) throw new Error(`File not found: ${from}`);
    mockFs[to] = mockFs[from];
    delete mockFs[from];
  }),
};

vi.mock('@tauri-apps/plugin-fs', () => {
  const guard = <T extends (...a: never[]) => unknown>(fn: T) =>
    ((...args: Parameters<T>) => {
      if (!tauriAvailable) throw new Error('Not in Tauri');
      return fn(...args);
    }) as T;

  return {
    get BaseDirectory() { return fsMock.BaseDirectory; },
    exists: guard(fsMock.exists),
    mkdir: guard(fsMock.mkdir),
    readTextFile: guard(fsMock.readTextFile),
    writeTextFile: guard(fsMock.writeTextFile),
    readFile: guard(fsMock.readFile),
    writeFile: guard(fsMock.writeFile),
    remove: guard(fsMock.remove),
    rename: guard(fsMock.rename),
  };
});

// Mock URL.createObjectURL / revokeObjectURL
const createdUrls: string[] = [];
const revokedUrls: string[] = [];
globalThis.URL.createObjectURL = vi.fn((blob: Blob) => {
  const url = `blob:mock-${createdUrls.length}`;
  createdUrls.push(url);
  return url;
});
globalThis.URL.revokeObjectURL = vi.fn((url: string) => {
  revokedUrls.push(url);
});

// ──────────────────────────────────────────────────────────────────────────────
// Import the store AFTER mocks are set up
// ──────────────────────────────────────────────────────────────────────────────

import { libraryStore, createLibraryStore, LIBRARY_READ_ONLY_MESSAGE } from './libraryStore.svelte';
import type { LibraryItem } from './libraryStore.svelte';

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function makeItem(overrides: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id: overrides.id ?? `item-${Date.now()}-${Math.random()}`,
    type: 'audio',
    name: 'Test Clip',
    audioUrl: 'blob:test',
    createdAt: new Date('2025-01-15T10:00:00Z'),
    ...overrides,
  };
}

function makeBlob(): Blob {
  // Minimal WAV-like blob for testing
  return new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: 'audio/wav' });
}

// ──────────────────────────────────────────────────────────────────────────────
// Tests — localStorage fallback (default, no Tauri)
// ──────────────────────────────────────────────────────────────────────────────

describe('libraryStore (localStorage fallback)', () => {
  beforeEach(async () => {
    tauriAvailable = false;
    mockFs = {};
    createdUrls.length = 0;
    revokedUrls.length = 0;
    vi.clearAllMocks();
    await libraryStore.clearAll();
  });

  it('starts with empty recent and saved lists', () => {
    expect(libraryStore.recent).toEqual([]);
    expect(libraryStore.saved).toEqual([]);
  });

  it('reports initialized after init completes', () => {
    expect(libraryStore.initialized).toBe(true);
  });

  // ── Recent cache ────────────────────────────────────────────────────────

  it('adds item to recent cache', () => {
    libraryStore.addToRecent(makeItem({ id: '1' }));
    expect(libraryStore.recent.length).toBe(1);
    expect(libraryStore.recent[0].id).toBe('1');
  });

  it('prepends new items to recent (most recent first)', () => {
    libraryStore.addToRecent(makeItem({ id: 'a', name: 'First' }));
    libraryStore.addToRecent(makeItem({ id: 'b', name: 'Second' }));
    expect(libraryStore.recent[0].id).toBe('b');
    expect(libraryStore.recent[1].id).toBe('a');
  });

  it('limits recent cache to maxRecent items', () => {
    for (let i = 0; i < 15; i++) {
      libraryStore.addToRecent(makeItem({ id: String(i), name: `Clip ${i}` }));
    }
    expect(libraryStore.recent.length).toBe(10); // MAX_RECENT_DEFAULT
  });

  it('respects setMaxRecent and trims existing items', () => {
    for (let i = 0; i < 8; i++) {
      libraryStore.addToRecent(makeItem({ id: String(i) }));
    }
    expect(libraryStore.recent.length).toBe(8);

    libraryStore.setMaxRecent(5);
    expect(libraryStore.maxRecent).toBe(5);
    expect(libraryStore.recent.length).toBe(5);
  });

  it('clearRecent empties list and revokes blob URLs', () => {
    libraryStore.addToRecent(makeItem({ id: '1', audioUrl: 'blob:url1' }));
    libraryStore.addToRecent(makeItem({ id: '2', audioUrl: 'blob:url2' }));
    libraryStore.clearRecent();
    expect(libraryStore.recent.length).toBe(0);
    expect(revokedUrls).toContain('blob:url1');
    expect(revokedUrls).toContain('blob:url2');
  });

  it('clearRecent skips non-blob URLs', () => {
    libraryStore.addToRecent(makeItem({ id: '1', audioUrl: '' }));
    libraryStore.clearRecent();
    expect(revokedUrls.length).toBe(0);
  });

  // ── Saved library ──────────────────────────────────────────────────────

  it('saves item to library', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1', type: 'clone', name: 'My Voice' }));
    expect(libraryStore.saved.length).toBe(1);
    expect(libraryStore.saved[0].name).toBe('My Voice');
  });

  it('prepends saved items (newest first)', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1', name: 'First' }));
    await libraryStore.saveToLibrary(makeItem({ id: '2', name: 'Second' }));
    expect(libraryStore.saved[0].id).toBe('2');
    expect(libraryStore.saved[1].id).toBe('1');
  });

  it('removes item from library', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1' }));
    expect(libraryStore.saved.length).toBe(1);
    await libraryStore.removeFromLibrary('1');
    expect(libraryStore.saved.length).toBe(0);
  });

  it('removeFromLibrary revokes blob URLs', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1', audioUrl: 'blob:saved-url' }));
    await libraryStore.removeFromLibrary('1');
    expect(revokedUrls).toContain('blob:saved-url');
  });

  it('removeFromLibrary is safe for non-existent IDs', async () => {
    await libraryStore.removeFromLibrary('nonexistent');
    expect(libraryStore.saved.length).toBe(0);
  });

  it('updates item in library', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1', name: 'Original' }));
    await libraryStore.updateItem('1', { name: 'Updated' });
    expect(libraryStore.saved[0].name).toBe('Updated');
  });

  it('updateItem preserves other fields', async () => {
    await libraryStore.saveToLibrary(makeItem({
      id: '1',
      name: 'Original',
      type: 'clone',
      comment: 'test comment',
    }));
    await libraryStore.updateItem('1', { name: 'Updated' });
    expect(libraryStore.saved[0].type).toBe('clone');
    expect(libraryStore.saved[0].comment).toBe('test comment');
  });

  it('updateItem is no-op for non-existent IDs', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1', name: 'Original' }));
    await libraryStore.updateItem('nonexistent', { name: 'Updated' });
    expect(libraryStore.saved[0].name).toBe('Original');
  });

  // ── clearAll ───────────────────────────────────────────────────────────

  it('clearAll removes all recent and saved items', async () => {
    libraryStore.addToRecent(makeItem({ id: 'r1' }));
    await libraryStore.saveToLibrary(makeItem({ id: 's1' }));
    await libraryStore.clearAll();
    expect(libraryStore.recent.length).toBe(0);
    expect(libraryStore.saved.length).toBe(0);
  });

  it('clearAll revokes all blob URLs from both recent and saved', async () => {
    libraryStore.addToRecent(makeItem({ id: 'r1', audioUrl: 'blob:recent' }));
    await libraryStore.saveToLibrary(makeItem({ id: 's1', audioUrl: 'blob:saved' }));
    await libraryStore.clearAll();
    expect(revokedUrls).toContain('blob:recent');
    expect(revokedUrls).toContain('blob:saved');
  });

  it('clearAll removes localStorage entry', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1' }));
    expect(localStorage.getItem('privatevoice-library')).not.toBeNull();
    await libraryStore.clearAll();
    expect(localStorage.getItem('privatevoice-library')).toBeNull();
  });

  // ── localStorage persistence ───────────────────────────────────────────

  it('persists metadata to localStorage (not audioUrl)', async () => {
    await libraryStore.saveToLibrary(makeItem({
      id: 'persist-1',
      name: 'Persisted',
      audioUrl: 'blob:should-not-persist',
      metadata: { speaker: 'aiden' },
    }));

    const stored = JSON.parse(localStorage.getItem('privatevoice-library')!);
    expect(stored.saved).toHaveLength(1);
    expect(stored.saved[0].id).toBe('persist-1');
    expect(stored.saved[0].name).toBe('Persisted');
    // audioUrl should be stripped from persisted data
    expect(stored.saved[0].audioUrl).toBeUndefined();
    // createdAt should be ISO string
    expect(typeof stored.saved[0].createdAt).toBe('string');
    // metadata preserved
    expect(stored.saved[0].metadata.speaker).toBe('aiden');
  });

  // ── Metadata fields ────────────────────────────────────────────────────

  it('preserves all metadata fields through save/retrieve', async () => {
    await libraryStore.saveToLibrary(makeItem({
      id: 'meta-1',
      type: 'design',
      name: 'Designed Voice',
      comment: 'Great for narration',
      tags: ['warm', 'male'],
      metadata: {
        speaker: 'ryan',
        language: 'en',
        voiceDescription: 'A warm male voice',
        modelId: '1.7b-design',
      },
    }));

    const item = libraryStore.saved[0];
    expect(item.comment).toBe('Great for narration');
    expect(item.tags).toEqual(['warm', 'male']);
    expect(item.metadata?.speaker).toBe('ryan');
    expect(item.metadata?.voiceDescription).toBe('A warm male voice');
    expect(item.metadata?.modelId).toBe('1.7b-design');
  });

  it('handles items with all three types', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1', type: 'audio' }));
    await libraryStore.saveToLibrary(makeItem({ id: '2', type: 'clone' }));
    await libraryStore.saveToLibrary(makeItem({ id: '3', type: 'design' }));

    expect(libraryStore.saved.map(i => i.type)).toEqual(['design', 'clone', 'audio']);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Tests — reference audio (what makes a saved clone reusable as a voice)
// ──────────────────────────────────────────────────────────────────────────────

describe('libraryStore reference audio', () => {
  beforeEach(async () => {
    tauriAvailable = false;
    mockFs = {};
    createdUrls.length = 0;
    revokedUrls.length = 0;
    vi.clearAllMocks();
    await libraryStore.clearAll();
  });

  it('marks a clone saved with reference audio as reusable', async () => {
    const reference = makeBlob();

    const result = await libraryStore.saveToLibrary(
      makeItem({ id: 'ref-1', type: 'clone', name: 'Voice 1' }),
      undefined,
      reference
    );

    expect(result.ok).toBe(true);
    const saved = libraryStore.saved.find(i => i.id === 'ref-1');
    expect(saved?.metadata?.hasReferenceAudio).toBe(true);
  });

  it('returns the stored reference blob for reuse', async () => {
    const reference = makeBlob();
    await libraryStore.saveToLibrary(
      makeItem({ id: 'ref-1', type: 'clone' }),
      undefined,
      reference
    );

    const roundTripped = await libraryStore.getReferenceBlob('ref-1');
    expect(roundTripped).toBe(reference);
  });

  it('leaves a clone saved without reference audio unusable as a voice', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: 'ref-2', type: 'clone' }));

    const saved = libraryStore.saved.find(i => i.id === 'ref-2');
    expect(saved?.metadata?.hasReferenceAudio).toBeFalsy();
    expect(await libraryStore.getReferenceBlob('ref-2')).toBeNull();
  });

  it('preserves existing metadata when recording the reference flag', async () => {
    await libraryStore.saveToLibrary(
      makeItem({
        id: 'ref-3',
        type: 'clone',
        metadata: { referenceText: 'Testing, testing.', lowQualityMode: true },
      }),
      undefined,
      makeBlob()
    );

    const saved = libraryStore.saved.find(i => i.id === 'ref-3');
    expect(saved?.metadata?.referenceText).toBe('Testing, testing.');
    expect(saved?.metadata?.lowQualityMode).toBe(true);
    expect(saved?.metadata?.hasReferenceAudio).toBe(true);
  });

  it('drops the reference when the item is removed', async () => {
    await libraryStore.saveToLibrary(
      makeItem({ id: 'ref-4', type: 'clone' }),
      undefined,
      makeBlob()
    );
    await libraryStore.removeFromLibrary('ref-4');

    expect(await libraryStore.getReferenceBlob('ref-4')).toBeNull();
  });

  it('keeps the object URL out of persisted metadata', async () => {
    await libraryStore.saveToLibrary(
      makeItem({ id: 'ref-5', type: 'clone' }),
      undefined,
      makeBlob()
    );

    const stored = JSON.parse(localStorage.getItem('privatevoice-library') ?? '{}');
    expect(stored.saved[0].audioUrl).toBeUndefined();
    expect(stored.saved[0].metadata.hasReferenceAudio).toBe(true);
  });

  // Regression guard for the shape of the original bug: an item must never
  // advertise a voice it cannot deliver. localStorage holds no blobs, so a
  // restored item's flag is cleared no matter what the stored metadata claims.
  it('clears the reusable flag for items restored from localStorage', async () => {
    localStorage.setItem(
      'privatevoice-library',
      JSON.stringify({
        saved: [{
          id: 'restored-1',
          type: 'clone',
          name: 'Voice 1',
          createdAt: '2026-08-15T00:00:00.000Z',
          metadata: { referenceText: 'Testing.', hasReferenceAudio: true },
        }],
      })
    );

    await libraryStore.reload();

    const restored = libraryStore.saved.find(i => i.id === 'restored-1');
    expect(restored).toBeDefined();
    expect(restored?.metadata?.hasReferenceAudio).toBeFalsy();
    expect(restored?.metadata?.referenceText).toBe('Testing.');
    expect(await libraryStore.getReferenceBlob('restored-1')).toBeNull();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Tests — Tauri FS path (mocked)
// ──────────────────────────────────────────────────────────────────────────────

describe('libraryStore (Tauri FS mocked)', () => {
  // Since libraryStore is a singleton that already initialized with localStorage,
  // we test the underlying Tauri FS functions indirectly through the mock behavior.
  // The init() ran once on module load; these tests verify the FS mock contract.

  beforeEach(() => {
    tauriAvailable = true;
    mockFs = {};
    createdUrls.length = 0;
    revokedUrls.length = 0;
    vi.clearAllMocks();
  });

  it('mock FS exists returns false for missing files', async () => {
    expect(await fsMock.exists('nonexistent')).toBe(false);
  });

  it('mock FS write and read cycle works for text files', async () => {
    const items = [{ id: '1', type: 'audio', name: 'Test', createdAt: '2025-01-15T10:00:00.000Z' }];
    await fsMock.writeTextFile('library/index.json', JSON.stringify(items));
    expect(await fsMock.exists('library/index.json')).toBe(true);

    const content = await fsMock.readTextFile('library/index.json');
    const parsed = JSON.parse(content as string);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe('1');
  });

  it('mock FS write and read cycle works for binary files', async () => {
    const data = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    await fsMock.writeFile('library/test.wav', data);
    expect(await fsMock.exists('library/test.wav')).toBe(true);

    const read = await fsMock.readFile('library/test.wav');
    expect(read).toEqual(data);
  });

  it('mock FS remove deletes files', async () => {
    await fsMock.writeTextFile('library/test.txt', 'hello');
    expect(await fsMock.exists('library/test.txt')).toBe(true);
    await fsMock.remove('library/test.txt');
    expect(await fsMock.exists('library/test.txt')).toBe(false);
  });

  it('mock FS readTextFile throws for missing files', async () => {
    await expect(fsMock.readTextFile('nonexistent')).rejects.toThrow();
  });

  it('mock FS readFile throws for missing files', async () => {
    await expect(fsMock.readFile('nonexistent')).rejects.toThrow();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Tests — Edge cases and robustness
// ──────────────────────────────────────────────────────────────────────────────

describe('libraryStore edge cases', () => {
  beforeEach(async () => {
    tauriAvailable = false;
    mockFs = {};
    createdUrls.length = 0;
    revokedUrls.length = 0;
    vi.clearAllMocks();
    await libraryStore.clearAll();
  });

  it('handles rapid sequential saves', async () => {
    const promises = [];
    for (let i = 0; i < 5; i++) {
      promises.push(libraryStore.saveToLibrary(makeItem({ id: `rapid-${i}` })));
    }
    await Promise.all(promises);
    expect(libraryStore.saved.length).toBe(5);
  });

  it('handles save then immediate remove', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: 'quick' }));
    await libraryStore.removeFromLibrary('quick');
    expect(libraryStore.saved.length).toBe(0);
  });

  it('handles empty name in item', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: 'empty-name', name: '' }));
    expect(libraryStore.saved[0].name).toBe('');
  });

  it('handles very long name in item', async () => {
    const longName = 'A'.repeat(1000);
    await libraryStore.saveToLibrary(makeItem({ id: 'long-name', name: longName }));
    expect(libraryStore.saved[0].name).toBe(longName);
  });

  it('handles special characters in name', async () => {
    const specialName = 'Voice <script>alert("xss")</script> & "quotes"';
    await libraryStore.saveToLibrary(makeItem({ id: 'special', name: specialName }));
    expect(libraryStore.saved[0].name).toBe(specialName);
  });

  it('handles multiple updates to same item', async () => {
    await libraryStore.saveToLibrary(makeItem({ id: '1', name: 'v1' }));
    await libraryStore.updateItem('1', { name: 'v2' });
    await libraryStore.updateItem('1', { name: 'v3' });
    await libraryStore.updateItem('1', { comment: 'added comment' });
    expect(libraryStore.saved[0].name).toBe('v3');
    expect(libraryStore.saved[0].comment).toBe('added comment');
  });

  it('adding to recent at maxRecent keeps only newest items', () => {
    libraryStore.setMaxRecent(3);
    libraryStore.addToRecent(makeItem({ id: '1', name: 'oldest' }));
    libraryStore.addToRecent(makeItem({ id: '2', name: 'middle' }));
    libraryStore.addToRecent(makeItem({ id: '3', name: 'newer' }));
    libraryStore.addToRecent(makeItem({ id: '4', name: 'newest' }));

    expect(libraryStore.recent.length).toBe(3);
    expect(libraryStore.recent[0].name).toBe('newest');
    expect(libraryStore.recent[2].name).toBe('middle');
    // 'oldest' should have been evicted
    expect(libraryStore.recent.find(i => i.name === 'oldest')).toBeUndefined();
  });

  it('createdAt is preserved as Date object', async () => {
    const date = new Date('2025-06-15T12:30:00Z');
    await libraryStore.saveToLibrary(makeItem({ id: '1', createdAt: date }));
    expect(libraryStore.saved[0].createdAt).toBeInstanceOf(Date);
    expect(libraryStore.saved[0].createdAt.toISOString()).toBe('2025-06-15T12:30:00.000Z');
  });

  it('handles items with optional fields undefined', async () => {
    await libraryStore.saveToLibrary({
      id: 'minimal',
      type: 'audio',
      name: 'Minimal',
      audioUrl: 'blob:test',
      createdAt: new Date(),
      // comment, tags, metadata all undefined
    });
    expect(libraryStore.saved[0].comment).toBeUndefined();
    expect(libraryStore.saved[0].tags).toBeUndefined();
    expect(libraryStore.saved[0].metadata).toBeUndefined();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Tests — on-disk library inside the desktop app (Tauri FS mocked)
// ──────────────────────────────────────────────────────────────────────────────

const INDEX = 'library/index.json';
const BAK = 'library/index.json.bak';

function storedEntry(id: string, extra: Record<string, unknown> = {}) {
  return { id, type: 'audio', name: `Item ${id}`, createdAt: '2025-01-15T10:00:00.000Z', ...extra };
}

function seedDisk(entries: Array<Record<string, unknown>>, withAudio = true) {
  mockFs[INDEX] = JSON.stringify(entries);
  if (withAudio) {
    for (const e of entries) mockFs[`library/${e.id}.wav`] = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
  }
}

async function openStore() {
  const store = createLibraryStore();
  await store.ready;
  return store;
}

describe('libraryStore on disk (crash-safe index)', () => {
  beforeEach(() => {
    tauriAvailable = true;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockFs = {};
    createdUrls.length = 0;
    revokedUrls.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    tauriAvailable = false;
  });

  it('writes the index through a temp file and a rename, never in place', async () => {
    const store = await openStore();
    const result = await store.saveToLibrary(makeItem({ id: 'a' }), makeBlob());

    expect(result).toEqual({ ok: true });
    expect(fsMock.writeTextFile).not.toHaveBeenCalledWith(INDEX, expect.anything(), expect.anything());
    expect(fsMock.writeTextFile).toHaveBeenCalledWith('library/index.json.tmp', expect.any(String), expect.anything());
    expect(fsMock.rename).toHaveBeenCalledWith('library/index.json.tmp', INDEX, expect.anything());
    expect(JSON.parse(mockFs[INDEX] as string).map((e: { id: string }) => e.id)).toEqual(['a']);
  });

  it('keeps the previous good index as index.json.bak', async () => {
    seedDisk([storedEntry('old')]);
    const store = await openStore();

    await store.saveToLibrary(makeItem({ id: 'new' }), makeBlob());

    expect(JSON.parse(mockFs[BAK] as string).map((e: { id: string }) => e.id)).toEqual(['old']);
    expect(JSON.parse(mockFs[INDEX] as string).map((e: { id: string }) => e.id)).toEqual(['new', 'old']);
  });

  it('a failed index write reports failure, rolls back and leaves index.json intact', async () => {
    seedDisk([storedEntry('keep')]);
    const before = mockFs[INDEX];
    const store = await openStore();

    // A full disk: the temp file cannot be written.
    fsMock.writeTextFile.mockImplementationOnce(async () => {
      throw new Error('ENOSPC: no space left on device');
    });
    const result = await store.saveToLibrary(makeItem({ id: 'lost' }), makeBlob());

    expect(result).toEqual({ ok: false, error: expect.stringContaining('ENOSPC') });
    expect(store.saved.map((i) => i.id)).toEqual(['keep']);
    expect(mockFs[INDEX]).toBe(before);
    // The audio written for the failed save is not left behind as an orphan.
    expect('library/lost.wav' in mockFs).toBe(false);
  });

  it('a failed rename is retried once before giving up', async () => {
    const store = await openStore();
    fsMock.rename.mockImplementationOnce(async () => {
      throw new Error('EBUSY');
    });

    const result = await store.saveToLibrary(makeItem({ id: 'a' }), makeBlob());

    expect(result).toEqual({ ok: true });
    expect(fsMock.rename).toHaveBeenCalledTimes(2);
  });

  it('a failed index write during a rename returns an error and keeps the old name', async () => {
    seedDisk([storedEntry('x', { name: 'Original' })]);
    const store = await openStore();
    fsMock.rename.mockImplementation(async () => {
      throw new Error('EACCES');
    });

    const result = await store.updateItem('x', { name: 'Renamed' });

    expect(result.ok).toBe(false);
    expect(store.saved[0].name).toBe('Original');
    expect(JSON.parse(mockFs[INDEX] as string)[0].name).toBe('Original');
    fsMock.rename.mockReset();
  });

  it('an unreadable index makes the library read-only instead of empty-and-writable', async () => {
    mockFs[INDEX] = '{"truncated": ';
    const store = await openStore();

    expect(store.loadError).toMatch(/damaged/);
    const result = await store.saveToLibrary(makeItem({ id: 'e' }), makeBlob());

    expect(result).toEqual({ ok: false, error: LIBRARY_READ_ONLY_MESSAGE });
    // The damaged index was not overwritten with a one-item library.
    expect(mockFs[INDEX]).toBe('{"truncated": ');
    expect(fsMock.rename).not.toHaveBeenCalled();
  });

  it('an index that cannot even be checked is an error, not an empty library', async () => {
    seedDisk([storedEntry('a')]);
    fsMock.exists.mockImplementation(async (path: string) => {
      if (path === INDEX) throw new Error('forbidden path');
      return path in mockFs;
    });

    const store = await openStore();

    expect(store.loadError).toContain('forbidden path');
    expect((await store.saveToLibrary(makeItem({ id: 'b' }), makeBlob())).ok).toBe(false);
    fsMock.exists.mockImplementation(async (path: string) => path in mockFs);
  });

  it('recovers from index.json.bak and sets the damaged file aside', async () => {
    mockFs[INDEX] = '';
    mockFs[BAK] = JSON.stringify([storedEntry('a'), storedEntry('b')]);
    mockFs['library/a.wav'] = new Uint8Array([1]);
    mockFs['library/b.wav'] = new Uint8Array([1]);

    const store = await openStore();

    expect(store.loadError).toBeNull();
    expect(store.restoredFromBackup).toBe(true);
    expect(store.saved.map((i) => i.id)).toEqual(['a', 'b']);
    expect(Object.keys(mockFs).some((k) => k.startsWith('library/index.damaged-'))).toBe(true);

    // And the library is writable again.
    expect((await store.saveToLibrary(makeItem({ id: 'c' }), makeBlob())).ok).toBe(true);
    expect(JSON.parse(mockFs[INDEX] as string).map((e: { id: string }) => e.id)).toEqual(['c', 'a', 'b']);
  });

  it('resetDamagedIndex keeps the damaged file and makes the library writable', async () => {
    mockFs[INDEX] = 'not json';
    const store = await openStore();
    expect(store.loadError).not.toBeNull();

    expect(await store.resetDamagedIndex()).toEqual({ ok: true });

    expect(store.loadError).toBeNull();
    const damaged = Object.keys(mockFs).find((k) => k.startsWith('library/index.damaged-'));
    expect(damaged && mockFs[damaged]).toBe('not json');
    expect((await store.saveToLibrary(makeItem({ id: 'n' }), makeBlob())).ok).toBe(true);
  });

  it('does not read any audio at launch; reads it once, when first played', async () => {
    seedDisk([storedEntry('a'), storedEntry('b'), storedEntry('c')]);
    const store = await openStore();

    expect(fsMock.readFile).not.toHaveBeenCalled();
    expect(store.saved.every((i) => i.audioUrl === '')).toBe(true);

    const url = await store.ensureAudioUrl('b');
    expect(url).toMatch(/^blob:/);
    expect(await store.ensureAudioUrl('b')).toBe(url);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it('hides an entry whose audio file is missing but keeps its metadata in the index', async () => {
    seedDisk([storedEntry('present')]);
    mockFs[INDEX] = JSON.stringify([storedEntry('present'), storedEntry('gone', { name: 'Gone voice' })]);

    const store = await openStore();
    expect(store.saved.map((i) => i.id)).toEqual(['present']);

    await store.saveToLibrary(makeItem({ id: 'new' }), makeBlob());
    const ids = JSON.parse(mockFs[INDEX] as string).map((e: { id: string }) => e.id);
    expect(ids).toContain('gone');
  });

  it('deletes the files only after the index no longer refers to them', async () => {
    seedDisk([storedEntry('a', { metadata: { hasReferenceAudio: true } })]);
    mockFs['library/a.ref.wav'] = new Uint8Array([1]);
    const store = await openStore();

    expect(await store.removeFromLibrary('a')).toEqual({ ok: true });
    expect(JSON.parse(mockFs[INDEX] as string)).toEqual([]);
    expect('library/a.wav' in mockFs).toBe(false);
    expect('library/a.ref.wav' in mockFs).toBe(false);
  });

  it('exports a saved item by reading its audio from disk', async () => {
    seedDisk([storedEntry('a')]);
    const store = await openStore();

    const blob = await store.getAudioBlob('a');
    expect(blob).not.toBeNull();
    expect(blob!.type).toBe('audio/wav');
  });
});

describe('libraryStore recent entries own their audio', () => {
  beforeEach(async () => {
    tauriAvailable = false;
    await libraryStore.clearAll();
    libraryStore.setMaxRecent(10);
    createdUrls.length = 0;
    revokedUrls.length = 0;
  });

  it('gives each recent entry its own URL, so revoking the output URL cannot break it', () => {
    const outputUrl = 'blob:output-player';
    libraryStore.addToRecent(makeItem({ id: 'first', audioUrl: outputUrl }), makeBlob());
    libraryStore.addToRecent(makeItem({ id: 'second', audioUrl: outputUrl }), makeBlob());

    const urls = libraryStore.recent.map((i) => i.audioUrl);
    expect(urls).not.toContain(outputUrl);
    expect(new Set(urls).size).toBe(2);
    expect(revokedUrls).toEqual([]);
  });

  it('revokes the URL of an entry that drops off the end', () => {
    libraryStore.setMaxRecent(2);
    libraryStore.addToRecent(makeItem({ id: '1' }), makeBlob());
    const firstUrl = libraryStore.recent[0].audioUrl;
    libraryStore.addToRecent(makeItem({ id: '2' }), makeBlob());
    libraryStore.addToRecent(makeItem({ id: '3' }), makeBlob());

    expect(libraryStore.recent.map((i) => i.id)).toEqual(['3', '2']);
    expect(revokedUrls).toContain(firstUrl);
  });

  it('setMaxRecent revokes the URLs of the entries it drops', () => {
    for (const id of ['1', '2', '3']) libraryStore.addToRecent(makeItem({ id }), makeBlob());
    const dropped = libraryStore.recent.slice(1).map((i) => i.audioUrl);

    libraryStore.setMaxRecent(1);

    expect(libraryStore.recent.map((i) => i.id)).toEqual(['3']);
    for (const url of dropped) expect(revokedUrls).toContain(url);
  });

  it('can delete and rename a recent entry', async () => {
    libraryStore.addToRecent(makeItem({ id: 'r1', name: 'Take one' }), makeBlob());
    libraryStore.addToRecent(makeItem({ id: 'r2', name: 'Take two' }), makeBlob());

    expect((await libraryStore.updateItem('r1', { name: 'Best take' })).ok).toBe(true);
    expect(libraryStore.recent.find((i) => i.id === 'r1')?.name).toBe('Best take');

    expect((await libraryStore.removeFromLibrary('r2')).ok).toBe(true);
    expect(libraryStore.recent.map((i) => i.id)).toEqual(['r1']);
  });

  it('exports a recent entry from its own blob', async () => {
    const blob = makeBlob();
    libraryStore.addToRecent(makeItem({ id: 'r' }), blob);
    expect(await libraryStore.getAudioBlob('r')).toBe(blob);
  });
});

describe('libraryStore write serialization and read failures', () => {
  beforeEach(() => {
    tauriAvailable = true;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockFs = {};
    createdUrls.length = 0;
    revokedUrls.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    tauriAvailable = false;
    fsMock.exists.mockImplementation(async (path: string) => path in mockFs);
    fsMock.readTextFile.mockImplementation(async (path: string) => {
      if (path in mockFs) return mockFs[path] as string;
      throw new Error(`File not found: ${path}`);
    });
    fsMock.writeTextFile.mockImplementation(async (path: string, content: string) => {
      mockFs[path] = content;
    });
    fsMock.rename.mockImplementation(async (from: string, to: string) => {
      if (!(from in mockFs)) throw new Error(`File not found: ${from}`);
      mockFs[to] = mockFs[from];
      delete mockFs[from];
    });
  });

  const ids = (text: unknown) => JSON.parse(text as string).map((e: { id: string }) => e.id);

  // FE-1
  it('overlapping saves both succeed and both stay in memory and on disk', async () => {
    const store = await openStore();
    // Delay the first rename, as a slow Tauri IPC round trip would.
    const realRename = fsMock.rename.getMockImplementation()!;
    fsMock.rename.mockImplementationOnce(async (from: string, to: string) => {
      await new Promise((r) => setTimeout(r, 20));
      return realRename(from, to);
    });

    const [ra, rb] = await Promise.all([
      store.saveToLibrary(makeItem({ id: 'a' }), makeBlob()),
      store.saveToLibrary(makeItem({ id: 'b' }), makeBlob()),
    ]);

    expect(ra).toEqual({ ok: true });
    expect(rb).toEqual({ ok: true });
    expect(store.saved.map((i) => i.id)).toEqual(['b', 'a']);
    expect(ids(mockFs[INDEX])).toEqual(['b', 'a']);
    expect('library/a.wav' in mockFs).toBe(true);
    expect('library/b.wav' in mockFs).toBe(true);
  });

  it('a failed save rolls back only itself, not a concurrent save', async () => {
    const store = await openStore();
    let calls = 0;
    const realWrite = fsMock.writeTextFile.getMockImplementation()!;
    fsMock.writeTextFile.mockImplementation(async (path: string, content: string) => {
      if (path === 'library/index.json.tmp' && calls++ === 0) throw new Error('ENOSPC');
      return realWrite(path, content);
    });

    const [ra, rb] = await Promise.all([
      store.saveToLibrary(makeItem({ id: 'a' }), makeBlob()),
      store.saveToLibrary(makeItem({ id: 'b' }), makeBlob()),
    ]);

    expect(ra.ok).toBe(false);
    expect(rb).toEqual({ ok: true });
    expect(store.saved.map((i) => i.id)).toEqual(['b']);
    expect(ids(mockFs[INDEX])).toEqual(['b']);
    expect('library/a.wav' in mockFs).toBe(false);
  });

  it('overlapping rename and delete leave a consistent index', async () => {
    seedDisk([storedEntry('x', { name: 'Old' }), storedEntry('y')]);
    const store = await openStore();

    const [r1, r2, r3] = await Promise.all([
      store.updateItem('x', { name: 'New' }),
      store.updateItem('x', { name: 'New' }),
      store.removeFromLibrary('y'),
    ]);

    expect([r1.ok, r2.ok, r3.ok]).toEqual([true, true, true]);
    const onDisk = JSON.parse(mockFs[INDEX] as string);
    expect(onDisk.map((e: { id: string }) => e.id)).toEqual(['x']);
    expect(onDisk[0].name).toBe('New');
    expect(store.saved.map((i) => i.name)).toEqual(['New']);
  });

  it('a failed delete puts the item back where it was', async () => {
    seedDisk([storedEntry('a'), storedEntry('b'), storedEntry('c')]);
    const store = await openStore();
    fsMock.rename.mockImplementation(async () => {
      throw new Error('EACCES');
    });

    const result = await store.removeFromLibrary('b');

    expect(result.ok).toBe(false);
    expect(store.saved.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect('library/b.wav' in mockFs).toBe(true);
  });

  // FE-3
  it('a read error on a healthy index.json does not fall back to the older backup', async () => {
    seedDisk([storedEntry('newest'), storedEntry('older')]);
    mockFs[BAK] = JSON.stringify([storedEntry('older')]);
    fsMock.readTextFile.mockImplementation(async (path: string) => {
      if (path === INDEX) throw new Error('EBUSY: resource busy or locked');
      if (path in mockFs) return mockFs[path] as string;
      throw new Error(`File not found: ${path}`);
    });

    const store = await openStore();

    expect(store.loadError).toContain('EBUSY');
    expect(store.loadErrorKind).toBe('io');
    expect(store.restoredFromBackup).toBe(false);
    const result = await store.saveToLibrary(makeItem({ id: 'c' }), makeBlob());
    expect(result).toEqual({ ok: false, error: LIBRARY_READ_ONLY_MESSAGE });
    // The newest index was neither overwritten nor set aside.
    expect(ids(mockFs[INDEX])).toEqual(['newest', 'older']);
    expect(Object.keys(mockFs).some((k) => k.includes('damaged'))).toBe(false);
  });

  it('a read error that clears on the retry loads the index normally', async () => {
    seedDisk([storedEntry('a')]);
    fsMock.readTextFile.mockImplementationOnce(async () => {
      throw new Error('EBUSY');
    });

    const store = await openStore();

    expect(store.loadError).toBeNull();
    expect(store.saved.map((i) => i.id)).toEqual(['a']);
  });

  it('a damaged index that cannot be copied aside keeps the library read-only', async () => {
    mockFs[INDEX] = 'garbage';
    mockFs[BAK] = JSON.stringify([storedEntry('a')]);
    mockFs['library/a.wav'] = new Uint8Array([1]);
    fsMock.writeTextFile.mockImplementation(async (path: string) => {
      throw new Error(`EACCES: ${path}`);
    });

    const store = await openStore();

    expect(store.loadError).not.toBeNull();
    expect((await store.saveToLibrary(makeItem({ id: 'n' }), makeBlob())).ok).toBe(false);
    expect(mockFs[INDEX]).toBe('garbage');
  });

  it('a damaged index is copied aside before the backup is used', async () => {
    mockFs[INDEX] = 'garbage';
    mockFs[BAK] = JSON.stringify([storedEntry('a')]);
    mockFs['library/a.wav'] = new Uint8Array([1]);

    const store = await openStore();

    expect(store.restoredFromBackup).toBe(true);
    const copy = Object.keys(mockFs).find((k) => k.startsWith('library/index.damaged-'));
    expect(copy && mockFs[copy]).toBe('garbage');
  });

  // FE-4
  it('classifies a damaged index as corrupt and a failed read as io', async () => {
    mockFs[INDEX] = 'not json';
    const corrupt = await openStore();
    expect(corrupt.loadErrorKind).toBe('corrupt');

    mockFs = {};
    seedDisk([storedEntry('a')]);
    fsMock.exists.mockImplementation(async (path: string) => {
      if (path === 'library') throw new Error('EIO');
      return path in mockFs;
    });
    const io = await openStore();
    expect(io.loadErrorKind).toBe('io');
  });

  it('resetDamagedIndex reloads instead of resetting when the index is readable now', async () => {
    seedDisk([storedEntry('a'), storedEntry('b')]);
    let failing = true;
    fsMock.exists.mockImplementation(async (path: string) => {
      if (failing && path === 'library') throw new Error('EIO');
      return path in mockFs;
    });
    const store = await openStore();
    expect(store.loadErrorKind).toBe('io');

    failing = false;
    expect(await store.resetDamagedIndex()).toEqual({ ok: true });

    expect(store.loadError).toBeNull();
    expect(store.saved.map((i) => i.id)).toEqual(['a', 'b']);
    expect(ids(mockFs[INDEX])).toEqual(['a', 'b']);
    expect(Object.keys(mockFs).some((k) => k.includes('damaged'))).toBe(false);
  });

  it('reload (Try again) recovers from a passing read error', async () => {
    seedDisk([storedEntry('a')]);
    let failing = true;
    fsMock.exists.mockImplementation(async (path: string) => {
      if (failing && path === 'library') throw new Error('EIO');
      return path in mockFs;
    });
    const store = await openStore();
    expect(store.loadError).not.toBeNull();

    failing = false;
    await store.reload();

    expect(store.loadError).toBeNull();
    expect(store.loadErrorKind).toBeNull();
    expect(store.saved.map((i) => i.id)).toEqual(['a']);
  });

  it('resetDamagedIndex also sets the old backup aside', async () => {
    mockFs[INDEX] = 'not json';
    mockFs[BAK] = 'also not json';
    const store = await openStore();
    expect(store.loadErrorKind).toBe('corrupt');

    expect(await store.resetDamagedIndex()).toEqual({ ok: true });
    await store.saveToLibrary(makeItem({ id: 'n1' }), makeBlob());
    await store.saveToLibrary(makeItem({ id: 'n2' }), makeBlob());

    const bakCopy = Object.keys(mockFs).find((k) => k.startsWith('library/index.bak-damaged-'));
    expect(bakCopy && mockFs[bakCopy]).toBe('also not json');
  });

  // FE-5
  it('an unknown answer about the reference file keeps hasReferenceAudio', async () => {
    seedDisk([storedEntry('v', { metadata: { hasReferenceAudio: true } }), storedEntry('w')]);
    mockFs['library/v.ref.wav'] = new Uint8Array([1]);
    let failing = true;
    fsMock.exists.mockImplementation(async (path: string) => {
      if (failing && path === 'library/v.ref.wav') throw new Error('IPC hiccup');
      return path in mockFs;
    });

    const store = await openStore();
    failing = false;
    expect(store.saved.find((i) => i.id === 'v')?.metadata?.hasReferenceAudio).toBe(true);

    // An unrelated write must not drop the flag from the index.
    await store.removeFromLibrary('w');
    const onDisk = JSON.parse(mockFs[INDEX] as string);
    expect(onDisk[0].metadata.hasReferenceAudio).toBe(true);
  });

  it('a reference file that is definitely missing still clears the flag', async () => {
    seedDisk([storedEntry('v', { metadata: { hasReferenceAudio: true } })]);
    const store = await openStore();
    expect(store.saved[0].metadata?.hasReferenceAudio).toBeUndefined();
  });
});
