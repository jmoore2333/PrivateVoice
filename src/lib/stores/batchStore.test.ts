import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('$lib/api/ttsClient', () => {
  class GenerationCancelledError extends Error {
    constructor(message = 'Generation cancelled') {
      super(message);
      this.name = 'GenerationCancelledError';
    }
  }
  return {
    ttsClient: {
      generateBatch: vi.fn(),
      getBatchProgress: vi.fn(),
      cancelBatch: vi.fn(),
      abortGeneration: vi.fn(),
      abortBatch: vi.fn(),
    },
    GenerationCancelledError,
    isCancellation: (e: unknown) => (e as Error)?.name === 'GenerationCancelledError',
  };
});

vi.mock('$lib/utils/exportFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/utils/exportFile')>();
  return { ...actual, saveBlobAs: vi.fn() };
});

const REQUEST = {
  mode: 'voice-clone' as const,
  items: [{ text: 'one', output_filename: 'one.wav' }],
};

function idleProgress(overrides = {}) {
  return { total: 1, completed: 0, current_item: 'one.wav', status: 'running', ...overrides };
}

/** Wire generateBatch to stay pending until abortBatch rejects it, like a real fetch. */
async function wireAbortableBatch() {
  const { ttsClient, GenerationCancelledError } = await import('$lib/api/ttsClient');
  let rejectBatch: (reason: unknown) => void = () => {};
  vi.mocked(ttsClient.generateBatch).mockImplementation(
    () => new Promise<Blob>((_resolve, reject) => { rejectBatch = reject; })
  );
  vi.mocked(ttsClient.abortBatch).mockImplementation(() => {
    rejectBatch(new GenerationCancelledError());
  });
  return ttsClient;
}

/**
 * A File the store can actually read.
 *
 * jsdom's File does not implement `.text()`, which is the only File API
 * addFiles() uses, so a real `new File([...])` throws here.
 */
function makeTextFile(name: string, content: string): File {
  const file = new File([content], name, { type: 'text/plain' });
  Object.defineProperty(file, 'text', { value: async () => content });
  return file;
}

async function queueOneFile() {
  const { batchStore } = await import('./batchStore.svelte');
  await batchStore.addFiles([makeTextFile('one.txt', 'hello')]);
  return batchStore;
}

describe('batchStore error reporting (issue #13)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports a user cancellation as cancelled, not as a failure', async () => {
    const batchStore = await queueOneFile();
    const { ttsClient, GenerationCancelledError } = await import('$lib/api/ttsClient');

    vi.mocked(ttsClient.getBatchProgress).mockResolvedValue(idleProgress());
    vi.mocked(ttsClient.generateBatch).mockRejectedValue(new GenerationCancelledError());

    await batchStore.startBatch(REQUEST);

    expect(batchStore.state.progress.status).toBe('cancelled');
    expect(batchStore.state.error).toBeNull();
  });

  it('surfaces a real server error message instead of a generic fallback', async () => {
    const batchStore = await queueOneFile();
    const { ttsClient } = await import('$lib/api/ttsClient');

    vi.mocked(ttsClient.getBatchProgress).mockResolvedValue(idleProgress());
    vi.mocked(ttsClient.generateBatch).mockRejectedValue(
      new Error("Loaded model '0.6b' does not support mode 'voice-clone'")
    );

    await batchStore.startBatch(REQUEST);

    expect(batchStore.state.error).toContain('does not support mode');
    expect(batchStore.state.progress.status).toBe('error');
  });

  it('stops the batch and tells the server when progress stalls', async () => {
    vi.useFakeTimers();
    const batchStore = await queueOneFile();
    const { BATCH_STALL_TIMEOUT_MS } = await import('./batchStore.svelte');
    const ttsClient = await wireAbortableBatch();

    // The server answers every poll but never advances — a genuine stall.
    vi.mocked(ttsClient.getBatchProgress).mockResolvedValue(idleProgress());
    vi.mocked(ttsClient.cancelBatch).mockResolvedValue(undefined);

    const running = batchStore.startBatch(REQUEST);
    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS + 2000);
    await running;

    // The server must be told to stop — issue #13 saw it generate for 25 more minutes.
    expect(ttsClient.cancelBatch).toHaveBeenCalled();
    expect(batchStore.state.progress.status).toBe('error');
    expect(batchStore.state.error).toMatch(/no progress/i);
  });

  it('does not stall out while the server keeps making progress', async () => {
    vi.useFakeTimers();
    const batchStore = await queueOneFile();
    const { BATCH_STALL_TIMEOUT_MS } = await import('./batchStore.svelte');
    const ttsClient = await wireAbortableBatch();

    let completed = 0;
    vi.mocked(ttsClient.getBatchProgress).mockImplementation(async () =>
      idleProgress({ total: 100, completed: completed++ })
    );

    const running = batchStore.startBatch(REQUEST);
    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS * 2);

    expect(ttsClient.cancelBatch).not.toHaveBeenCalled();
    expect(batchStore.state.error).toBeNull();
    expect(batchStore.state.isProcessing).toBe(true);

    // Settle the pending batch so the poll timer is cleared before the next test.
    ttsClient.abortBatch();
    await running;
  });

  it('stalls out even when the server never answers the progress poll', async () => {
    vi.useFakeTimers();
    const batchStore = await queueOneFile();
    const { BATCH_STALL_TIMEOUT_MS } = await import('./batchStore.svelte');
    const ttsClient = await wireAbortableBatch();

    vi.mocked(ttsClient.cancelBatch).mockResolvedValue(undefined);
    // A wedged server: connections accepted, nothing ever answered. Generation
    // runs on a worker thread, so a native hang blocks the event loop and the
    // poll never settles. If staleness were only checked after a SUCCESSFUL
    // poll, this batch would hang forever now that the total timeout is gone.
    vi.mocked(ttsClient.getBatchProgress).mockImplementation(() => new Promise(() => {}));

    const running = batchStore.startBatch(REQUEST);
    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS + 2000);
    await running;

    expect(batchStore.state.progress.status).toBe('error');
    expect(batchStore.state.error).toMatch(/no progress/i);
    expect(batchStore.state.isProcessing).toBe(false);
  });

  it('does not hang when the cancel request itself never returns', async () => {
    vi.useFakeTimers();
    const batchStore = await queueOneFile();
    const { BATCH_STALL_TIMEOUT_MS } = await import('./batchStore.svelte');
    const ttsClient = await wireAbortableBatch();

    vi.mocked(ttsClient.getBatchProgress).mockResolvedValue(idleProgress());
    // /cancel-generation hangs too. Awaiting it before aborting would mean the
    // abort never happens and the batch never settles — the watchdog would
    // itself hang. Aborting first makes the outcome independent of this call.
    vi.mocked(ttsClient.cancelBatch).mockImplementation(() => new Promise(() => {}));

    const running = batchStore.startBatch(REQUEST);
    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS + 2000);
    await running;

    expect(batchStore.state.isProcessing).toBe(false);
    expect(batchStore.state.error).toMatch(/no progress/i);
  });

  it('tells the user nothing was saved, since a partial batch produces no files', async () => {
    vi.useFakeTimers();
    const batchStore = await queueOneFile();
    const { BATCH_STALL_TIMEOUT_MS } = await import('./batchStore.svelte');
    const ttsClient = await wireAbortableBatch();

    vi.mocked(ttsClient.cancelBatch).mockResolvedValue(undefined);
    vi.mocked(ttsClient.getBatchProgress).mockResolvedValue(
      idleProgress({ total: 10, completed: 6 })
    );

    const running = batchStore.startBatch(REQUEST);
    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS + 2000);
    await running;

    // The ZIP is only built after the final item, so "6 of 10" must not be
    // phrased as though six files were delivered.
    expect(batchStore.state.error).toMatch(/no files were saved/i);
  });
});

describe('batch file pre-flight (issue #13)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('rejects a file over the server per-item limit and names it', async () => {
    const { batchStore, MAX_BATCH_ITEM_CHARS } = await import('./batchStore.svelte');
    const tooLong = 'a'.repeat(MAX_BATCH_ITEM_CHARS + 1);

    await batchStore.addFiles([makeTextFile('chapter-one.txt', tooLong)]);

    expect(batchStore.state.files).toHaveLength(0);
    expect(batchStore.state.error).toContain('chapter-one.txt');
    // The message renders the limit with toLocaleString(), i.e. "2,000" — not
    // String(2000). Match either so the assertion tracks the message, not a
    // guess about its formatting.
    expect(batchStore.state.error).toMatch(/2,000|2000/);
  });

  it('keeps the files that fit when only some are too long', async () => {
    const { batchStore, MAX_BATCH_ITEM_CHARS } = await import('./batchStore.svelte');

    await batchStore.addFiles([
      makeTextFile('ok.txt', 'short and fine'),
      makeTextFile('huge.txt', 'a'.repeat(MAX_BATCH_ITEM_CHARS + 1)),
    ]);

    expect(batchStore.state.files.map((f) => f.name)).toEqual(['ok.txt']);
    expect(batchStore.state.error).toContain('huge.txt');
  });

  it('accepts a file exactly at the limit', async () => {
    const { batchStore, MAX_BATCH_ITEM_CHARS } = await import('./batchStore.svelte');

    await batchStore.addFiles([makeTextFile('edge.txt', 'a'.repeat(MAX_BATCH_ITEM_CHARS))]);

    expect(batchStore.state.files).toHaveLength(1);
    expect(batchStore.state.error).toBeNull();
  });

  it('records a character count for each accepted file', async () => {
    const { batchStore } = await import('./batchStore.svelte');

    await batchStore.addFiles([makeTextFile('ok.txt', 'hello')]);

    expect(batchStore.state.files[0].charCount).toBe(5);
    expect(batchStore.state.error).toBeNull();
  });

  it('reports skipped empty files without claiming nothing was valid', async () => {
    const { batchStore } = await import('./batchStore.svelte');

    await batchStore.addFiles([
      makeTextFile('good.txt', 'has content'),
      makeTextFile('blank.txt', '   \n  '),
    ]);

    expect(batchStore.state.files.map((f) => f.name)).toEqual(['good.txt']);
    expect(batchStore.state.error).toMatch(/empty/i);
  });
});

describe('batch output names (Unicode-safe, unique, format-aware)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('keeps non-Latin names instead of collapsing them all to one entry', async () => {
    const { batchStore, buildBatchItems } = await import('./batchStore.svelte');
    await batchStore.addFiles([
      makeTextFile('第一章.txt', 'one'),
      makeTextFile('第二章.txt', 'two'),
      makeTextFile('Глава 3.txt', 'three'),
      makeTextFile('Résumé intro.txt', 'four'),
    ]);

    const names = buildBatchItems(batchStore.state.files, 'wav').map((i) => i.output_filename);
    expect(names).toEqual(['第一章.wav', '第二章.wav', 'Глава 3.wav', 'Résumé intro.wav']);
  });

  it('uses the export format in use when the batch starts (no more .wav.mp3)', async () => {
    const { batchStore, buildBatchItems } = await import('./batchStore.svelte');
    await batchStore.addFiles([makeTextFile('chapter1.txt', 'text')]);

    expect(buildBatchItems(batchStore.state.files, 'mp3')[0].output_filename).toBe('chapter1.mp3');
    expect(buildBatchItems(batchStore.state.files, 'wav')[0].output_filename).toBe('chapter1.wav');
  });

  it('de-duplicates case-insensitively with " (2)" suffixes', async () => {
    const { batchStore, buildBatchItems } = await import('./batchStore.svelte');
    await batchStore.addFiles([
      makeTextFile('intro.txt', 'a'),
      makeTextFile('Intro.md', 'b'),
      makeTextFile('intro.txt', 'c'),
    ]);

    const names = buildBatchItems(batchStore.state.files, 'wav').map((i) => i.output_filename);
    expect(names).toEqual(['intro.wav', 'Intro (2).wav', 'intro (3).wav']);
  });

  it('NFC-normalises decomposed names so equal-looking names collide and dedupe', async () => {
    const { dedupeOutputNames } = await import('./batchStore.svelte');
    const decomposed = 'Cafe\u0301';
    const composed = 'Caf\u00e9';
    expect(dedupeOutputNames([decomposed, composed])).toEqual([composed, `${composed} (2)`]);
  });

  it('strips path separators and characters Windows forbids, and guards reserved names', async () => {
    const { sanitizeOutputStem, dedupeOutputNames } = await import('./batchStore.svelte');
    expect(sanitizeOutputStem('../../etc/evil')).toBe('_.._etc_evil');
    expect(sanitizeOutputStem('..\\..\\win')).toBe('_.._win');
    expect(sanitizeOutputStem('a:b*c?d"e<f>g|h')).toBe('a_b_c_d_e_f_g_h');
    expect(sanitizeOutputStem('trailing. . ')).toBe('trailing');
    expect(sanitizeOutputStem('CON')).toBe('_CON');
    expect(sanitizeOutputStem('lpt1.notes')).toBe('_lpt1.notes');
    expect(dedupeOutputNames(['', '...'])).toEqual(['item_1', 'item_2']);
  });

  it('cleans an edited name on commit and keeps it unique', async () => {
    const { batchStore, buildBatchItems } = await import('./batchStore.svelte');
    await batchStore.addFiles([makeTextFile('one.txt', 'a'), makeTextFile('two.txt', 'b')]);
    const second = batchStore.state.files[1];

    batchStore.updateOutputName(second.id, 'ONE.mp3');
    // Typing is stored as typed...
    expect(batchStore.state.files[1].outputName).toBe('ONE.mp3');
    batchStore.commitOutputName(second.id);
    // ...and cleaned up when the field is left.
    expect(batchStore.state.files[1].outputName).toBe('ONE (2)');
    expect(buildBatchItems(batchStore.state.files, 'wav')[1].output_filename).toBe('ONE (2).wav');
  });

  it('skips dropped files that are not text and names them', async () => {
    const { batchStore } = await import('./batchStore.svelte');
    const pdf = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' });
    Object.defineProperty(pdf, 'text', { value: async () => '%PDF' });

    await batchStore.addFiles([makeTextFile('ok.txt', 'fine'), pdf]);

    expect(batchStore.state.files.map((f) => f.name)).toEqual(['ok.txt']);
    expect(batchStore.state.error).toContain('scan.pdf');
  });
});

describe('batch ZIP export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('shows a failed save instead of falling back to a browser download', async () => {
    const batchStore = await queueOneFile();
    const { ttsClient } = await import('$lib/api/ttsClient');
    const { saveBlobAs } = await import('$lib/utils/exportFile');
    vi.mocked(ttsClient.getBatchProgress).mockResolvedValue(idleProgress({ completed: 1, status: 'completed' }));
    vi.mocked(ttsClient.generateBatch).mockResolvedValue(new Blob(['zip'], { type: 'application/zip' }));
    await batchStore.startBatch(REQUEST);

    vi.mocked(saveBlobAs).mockRejectedValue(new Error('Read-only file system'));
    await batchStore.downloadResults();

    expect(batchStore.state.error).toBe('Saving the ZIP failed: Read-only file system');
    const [, filename] = vi.mocked(saveBlobAs).mock.calls[0];
    expect(filename).toMatch(/^PrivateVoice_Batch_\d{4}-\d{2}-\d{2}_\d{6}\.zip$/);
  });
});

describe('batchStore re-entrancy (FE-2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores a second start while a batch runs, keeping its poll and lock', async () => {
    vi.useFakeTimers();
    const batchStore = await queueOneFile();
    const ttsClient = await wireAbortableBatch();
    vi.mocked(ttsClient.getBatchProgress).mockResolvedValue(idleProgress());

    const first = batchStore.startBatch(REQUEST);
    const second = batchStore.startBatch(REQUEST);
    await second;

    expect(ttsClient.generateBatch).toHaveBeenCalledTimes(1);
    expect(batchStore.state.isProcessing).toBe(true);

    // The first batch's progress poll is still running.
    vi.mocked(ttsClient.getBatchProgress).mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ttsClient.getBatchProgress).toHaveBeenCalled();

    // And Cancel still reaches it.
    ttsClient.abortBatch();
    await first;
    expect(batchStore.state.isProcessing).toBe(false);
    expect(batchStore.state.progress.status).toBe('cancelled');
  });
});
