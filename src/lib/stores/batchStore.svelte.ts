import {
  ttsClient,
  isCancellation,
  type BatchItem,
  type BatchProgress,
  type BatchRequest,
} from "$lib/api/ttsClient";
import { settingsStore } from "./settingsStore.svelte";
import { saveBlobAs, localTimestamp } from "$lib/utils/exportFile";

export interface BatchFile {
  id: string;
  name: string;
  text: string;
  /**
   * Output file name WITHOUT extension. The extension comes from the export
   * format when the batch starts, because the format can change after files
   * are queued (the old code always appended .wav, so MP3 batches produced
   * "name.wav.mp3").
   */
  outputName: string;
  charCount: number;
}

export interface BatchResult {
  outputFilename: string;
}

export interface BatchState {
  files: BatchFile[];
  isProcessing: boolean;
  progress: BatchProgress;
  results: BatchResult[];
  zipBlob: Blob | null;
  error: string | null;
}

const EMPTY_PROGRESS: BatchProgress = {
  total: 0,
  completed: 0,
  current_item: "",
  status: "idle",
};

const POLL_INTERVAL_MS = 500;

/**
 * How long the server may report zero progress before the client gives up.
 *
 * Issue #13: a fixed total budget cannot suit both a 2-item batch and a 50-item
 * one. Liveness is the right signal — the progress poll already runs, so a
 * batch is healthy for as long as `completed` or `current_item` keeps moving.
 *
 * Deliberately generous. The server streams nothing until the whole ZIP is
 * built, so tripping this discards every item already generated — a false
 * positive is destructive, while a late true positive merely delays an outcome
 * the user is going to get anyway. The window must therefore clear the SLOWEST
 * plausible single item, not the average: the issue reporter saw ~5 minutes per
 * item, and a full 2,000-character item on a CPU-only machine can run several
 * times that.
 */
export const BATCH_STALL_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Server per-item cap, mirrored client-side (MAX_TEXT_LENGTH in main.py).
 *
 * Issue #13: without a pre-flight check a single oversized .txt failed the
 * whole batch with a 400 only after every file had been uploaded, and the
 * message did not say which file was at fault.
 */
export const MAX_BATCH_ITEM_CHARS = 2000;

/** Extensions accepted by the picker and by drag and drop. */
export const BATCH_TEXT_EXTENSIONS = [".txt", ".md"];

const MAX_OUTPUT_STEM_LENGTH = 120;
const WINDOWS_RESERVED_STEM = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// Characters no supported file system accepts in a name, plus control characters.
// eslint-disable-next-line no-control-regex
const UNSAFE_FILENAME_CHARS = /[\/\\:*?"<>|\u0000-\u001f\u007f]+/g;

/**
 * Turn a name into a safe output file stem (no extension).
 *
 * Unicode letters and digits are kept: the old ASCII allow-list turned every
 * Chinese, Japanese, Korean or Cyrillic name into "output", so whole batches
 * collapsed onto one ZIP entry. NFC-normalised (macOS hands over decomposed
 * names); path separators, characters Windows forbids and control characters
 * become "_"; leading dots and trailing dots or spaces are trimmed; Windows
 * reserved names get a "_" prefix. Returns "" when nothing usable is left.
 */
export function sanitizeOutputStem(input: string): string {
  let stem = input
    .normalize("NFC")
    .replace(UNSAFE_FILENAME_CHARS, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if (stem.length > MAX_OUTPUT_STEM_LENGTH) {
    stem = stem.slice(0, MAX_OUTPUT_STEM_LENGTH).replace(/[. ]+$/, "");
  }
  if (WINDOWS_RESERVED_STEM.test(stem.split(".")[0] ?? "")) stem = `_${stem}`;
  return stem;
}

/** Drop a trailing audio extension a user may have typed; the format decides it. */
function stripAudioExtension(name: string): string {
  return name.replace(/\.(wav|mp3)$/i, "");
}

/**
 * Make every name unique, case-insensitively (APFS and NTFS are
 * case-insensitive), by appending " (2)", " (3)", ... Empty names fall back
 * to item_<n>, matching the server's fallback.
 */
export function dedupeOutputNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((raw, index) => {
    const base = sanitizeOutputStem(stripAudioExtension(raw)) || `item_${index + 1}`;
    let candidate = base;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) {
      candidate = `${base} (${n})`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/** The request items for the queued files, with unique names in the chosen format. */
export function buildBatchItems(files: BatchFile[], format: string): BatchItem[] {
  const ext = format === "mp3" ? "mp3" : "wav";
  const names = dedupeOutputNames(files.map((f) => f.outputName));
  return files.map((file, i) => ({ text: file.text, output_filename: `${names[i]}.${ext}` }));
}

function isAcceptedTextFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return (
    BATCH_TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext)) ||
    file.type === "text/plain" ||
    file.type === "text/markdown"
  );
}

function createBatchStore() {
  let state = $state<BatchState>({
    files: [],
    isProcessing: false,
    progress: { ...EMPTY_PROGRESS },
    results: [],
    zipBlob: null,
    error: null,
  });

  let progressTimer: ReturnType<typeof setInterval> | null = null;
  let lastProgressAt = 0;
  let lastProgressKey = "";
  let stalledOut = false;

  function makeId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** Make the queued output names unique, renaming only the later duplicates. */
  function withUniqueNames(files: BatchFile[]): BatchFile[] {
    const names = dedupeOutputNames(files.map((f) => f.outputName));
    return files.map((file, i) => (file.outputName === names[i] ? file : { ...file, outputName: names[i] }));
  }

  async function addFiles(input: FileList | File[]) {
    const all = Array.from(input);
    const files = all.filter(isAcceptedTextFile);
    const notText = all.filter((file) => !isAcceptedTextFile(file)).map((file) => file.name);
    const added: BatchFile[] = [];
    const rejected: string[] = [];
    let emptyCount = 0;

    for (const file of files) {
      const text = await file.text();
      if (!text.trim()) {
        emptyCount += 1;
        continue;
      }
      if (text.length > MAX_BATCH_ITEM_CHARS) {
        rejected.push(`${file.name} (${text.length.toLocaleString()} characters)`);
        continue;
      }
      added.push({
        id: makeId(),
        name: file.name,
        text,
        outputName: (file.name || "").replace(/\.[^/.]+$/, ""),
        charCount: text.length,
      });
    }

    state.files = withUniqueNames([...state.files, ...added]);

    // Report every reason separately. The old single message claimed nothing
    // was valid even when the real problem was one oversized file among several.
    const problems: string[] = [];
    if (rejected.length > 0) {
      problems.push(
        `Skipped ${rejected.length === 1 ? "a file that is" : "files that are"} over the ` +
          `${MAX_BATCH_ITEM_CHARS.toLocaleString()} character limit per file: ${rejected.join(", ")}. ` +
          `Split ${rejected.length === 1 ? "it" : "them"} into smaller files.`
      );
    }
    if (emptyCount > 0) {
      problems.push(`Skipped ${emptyCount} empty file${emptyCount === 1 ? "" : "s"}.`);
    }
    if (notText.length > 0) {
      problems.push(
        `Skipped ${notText.length === 1 ? "a file that is" : "files that are"} not .txt or .md: ${notText.join(", ")}.`
      );
    }
    if (added.length === 0 && problems.length === 0) {
      problems.push("No valid text files were added.");
    }

    state.error = problems.length > 0 ? problems.join(" ") : null;
  }

  function removeFile(id: string) {
    state.files = state.files.filter((file) => file.id !== id);
  }

  /** Store what the user is typing; it is cleaned up when the field is left. */
  function updateOutputName(id: string, value: string) {
    state.files = state.files.map((file) =>
      file.id === id ? { ...file, outputName: value } : file
    );
  }

  /** Clean up an edited name and keep it unique among the queued files. */
  function commitOutputName(id: string) {
    const edited = state.files.find((file) => file.id === id);
    if (!edited) return;
    const others = state.files.filter((file) => file.id !== id);
    // The file being edited yields to the names already in the queue.
    const names = dedupeOutputNames([...others.map((f) => f.outputName), edited.outputName]);
    const finalName = names[names.length - 1];
    state.files = state.files.map((file) =>
      file.id === id ? { ...file, outputName: finalName } : file
    );
  }

  function clearFiles() {
    state.files = [];
    state.results = [];
    state.zipBlob = null;
    state.progress = { ...EMPTY_PROGRESS };
    state.error = null;
  }

  function setError(message: string | null) {
    state.error = message;
  }

  function stopPolling() {
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
  }

  /** Identity of a progress snapshot — changes whenever the server moves forward. */
  function progressKey(progress: BatchProgress): string {
    return `${progress.completed}|${progress.current_item}|${progress.status}`;
  }

  function handleStall() {
    stalledOut = true;
    // Abort FIRST. abortBatch is local and synchronous, so it guarantees
    // generateBatch rejects and the `finally` runs (clearing this interval).
    // Awaiting the network call first would mean a hung /cancel-generation
    // leaves the batch pending forever — the exact hang this watchdog exists
    // to end. The two are independent requests; cancelBatch is best-effort
    // courtesy so the server stops burning CPU (issue #13: 25 minutes of it).
    ttsClient.abortBatch();
    void ttsClient.cancelBatch().catch(() => {
      // Best-effort — we are giving up either way.
    });
  }

  function startPolling() {
    stopPolling();
    lastProgressAt = Date.now();
    lastProgressKey = "";
    stalledOut = false;
    let pollInFlight = false;

    progressTimer = setInterval(() => {
      if (stalledOut) return;

      // Staleness is judged on the CLIENT tick, never behind an await. A server
      // that accepts connections but never answers (generation runs via
      // asyncio.to_thread, so a native hang blocks the event loop) would leave
      // an awaited poll pending forever — and with no total timeout any more,
      // the batch would hang indefinitely. The tick always fires; the poll is
      // merely how we learn about progress.
      if (Date.now() - lastProgressAt >= BATCH_STALL_TIMEOUT_MS) {
        handleStall();
        return;
      }

      // Never stack polls against an unresponsive server.
      if (pollInFlight) return;
      pollInFlight = true;

      void ttsClient
        .getBatchProgress()
        .then((progress) => {
          state.progress = progress;
          const key = progressKey(progress);
          if (key !== lastProgressKey) {
            lastProgressKey = key;
            lastProgressAt = Date.now();
          }
          // A poll that succeeds but reports no movement is NOT progress:
          // lastProgressAt stays put and the deadline keeps running.
        })
        .catch(() => {
          // A failed poll is not progress either. Deliberately does not touch
          // lastProgressAt, so a server that stops answering still stalls out.
        })
        .finally(() => {
          pollInFlight = false;
        });
    }, POLL_INTERVAL_MS);
  }

  async function startBatch(request: BatchRequest) {
    // One batch at a time. A second Start (a double-click while the reference
    // audio was being encoded) used to get a 409, and its cleanup then stopped
    // the first batch's progress poll and stall watchdog and unlocked the UI
    // while the first batch was still generating.
    if (state.isProcessing) return;
    if (state.files.length === 0) {
      state.error = "Add at least one text file to start batch processing.";
      return;
    }

    state.isProcessing = true;
    state.error = null;
    state.results = [];
    state.zipBlob = null;
    state.progress = {
      total: request.items.length,
      completed: 0,
      current_item: "",
      status: "running",
    };

    startPolling();
    const ownTimer = progressTimer;
    try {
      const zipBlob = await ttsClient.generateBatch(request);
      state.zipBlob = zipBlob;
      state.results = request.items.map((item) => ({ outputFilename: item.output_filename }));
      try {
        state.progress = await ttsClient.getBatchProgress();
      } catch {
        state.progress = {
          total: request.items.length,
          completed: request.items.length,
          current_item: "",
          status: "completed",
        };
      }
    } catch (e) {
      if (stalledOut) {
        const minutes = Math.round(BATCH_STALL_TIMEOUT_MS / 60000);
        // Do NOT imply the completed items were kept. The server builds the ZIP
        // only after the last item, so stopping early discards all of them —
        // saying "N of M finished" would read as N files delivered.
        state.error =
          `Batch stopped: the server reported no progress for ${minutes} minutes ` +
          `(it had reached ${state.progress.completed} of ${state.progress.total}). ` +
          `No files were saved — a batch is only downloadable once every item finishes. ` +
          `Try a smaller batch or shorter files.`;
        state.progress = { ...state.progress, status: "error" };
      } else if (isCancellation(e)) {
        state.progress = { ...state.progress, status: "cancelled" };
      } else {
        // Issue #13: an abort reason that was a plain string fell through both
        // branches and produced a bare "Batch generation failed" with no cause.
        state.error = e instanceof Error ? e.message : String(e) || "Batch generation failed";
        state.progress = { ...state.progress, status: "error" };
      }
    } finally {
      // Only stop the timer this run started.
      if (progressTimer === ownTimer) stopPolling();
      state.isProcessing = false;
    }
  }

  async function cancelBatch() {
    try {
      await ttsClient.cancelBatch();
    } catch {
      // Best-effort cancellation request.
    }
    ttsClient.abortBatch();
    state.progress = { ...state.progress, status: "cancelling" };
  }

  /**
   * Save the batch ZIP through the native save dialog. A failed save is shown
   * to the user; it no longer falls through to a browser download.
   */
  async function downloadResults(): Promise<void> {
    if (!state.zipBlob) return;
    const filename = `PrivateVoice_Batch_${localTimestamp()}.zip`;
    try {
      await saveBlobAs(
        state.zipBlob,
        filename,
        { name: "ZIP Archive", extensions: ["zip"] },
        settingsStore.state.exportFolder
      );
    } catch (e) {
      console.error("[batch] saving the ZIP failed:", e);
      state.error = `Saving the ZIP failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  return {
    get state() {
      return state;
    },
    addFiles,
    removeFile,
    updateOutputName,
    commitOutputName,
    clearFiles,
    setError,
    startBatch,
    cancelBatch,
    downloadResults,
  };
}

export const batchStore = createBatchStore();
