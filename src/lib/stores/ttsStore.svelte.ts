/**
 * TTS application state store using Svelte 5 runes.
 */

import {
  ttsClient,
  isCancellation,
  downloadByteCounts,
  GenerationTimeoutError,
  type DownloadProgress,
  type Speaker,
  PRESET_SPEAKERS,
} from "$lib/api/ttsClient";
import { settingsStore } from "./settingsStore.svelte";
import {
  saveBlobAs,
  localTimestamp,
  audioExtension,
  audioFilter,
  type ExportOutcome,
} from "$lib/utils/exportFile";

export type TTSMode = "custom-voice" | "voice-clone" | "voice-design";

// Model compatibility matrix
const MODEL_CAPABILITIES: Record<string, TTSMode[]> = {
  "0.6b": ["custom-voice"],
  "1.7b": ["custom-voice"],
  "0.6b-base": ["voice-clone"],
  "1.7b-base": ["voice-clone"],
  "1.7b-design": ["voice-design"],
};

export interface ModelOption {
  id: string;
  label: string;
  description: string;
  modes: TTSMode[];
}

export const MODEL_OPTIONS: ModelOption[] = [
  { id: "0.6b", label: "0.6B Custom", description: "Fast, Custom Voice", modes: ["custom-voice"] },
  { id: "1.7b", label: "1.7B Custom", description: "Quality, Custom Voice", modes: ["custom-voice"] },
  { id: "0.6b-base", label: "0.6B Base", description: "Voice Clone (fast)", modes: ["voice-clone"] },
  { id: "1.7b-base", label: "1.7B Base", description: "Voice Clone (quality)", modes: ["voice-clone"] },
  { id: "1.7b-design", label: "1.7B Design", description: "Voice Design", modes: ["voice-design"] },
];

// Get the recommended model for a mode
function getRecommendedModel(mode: TTSMode): string {
  switch (mode) {
    case "voice-design":
      return "1.7b-design";
    case "voice-clone":
      return "0.6b-base";
    case "custom-voice":
    default:
      return "0.6b";
  }
}

// Check if a model supports a mode
function modelSupportsMode(modelId: string | null, mode: TTSMode): boolean {
  if (!modelId) return false;
  const capabilities = MODEL_CAPABILITIES[modelId];
  return capabilities?.includes(mode) ?? false;
}

/** Progress of the model download behind the current loadModel() call. */
export interface ModelDownloadState {
  status: DownloadProgress["status"];
  fileName: string;
  /** Progress counters: bytes when `exactBytes`, otherwise whatever units the
   *  server's older fields used (they can be file counts), so only the ratio
   *  is meaningful. */
  done: number;
  total: number;
  /** The server reported real byte counts (total_bytes > 0). */
  exactBytes: boolean;
  /** Measured here from successive samples; 0 until known. */
  bytesPerSecond: number;
  /** Seconds left at the measured rate; 0 when unknown. */
  etaSeconds: number;
}

/** How often /download-progress is polled while a model loads. */
export const MODEL_DOWNLOAD_POLL_MS = 500;

/**
 * How long Cancel waits for the engine to confirm the stop before the UI stops
 * waiting on its own. The engine answers a cancelled request with 499; if it
 * cannot interrupt the current take, the request is abandoned after this.
 */
export const CANCEL_GRACE_MS = 10_000;

function initialSpeaker(): Speaker {
  const preferred = settingsStore.state.defaultSpeaker;
  return PRESET_SPEAKERS.includes(preferred as Speaker) ? (preferred as Speaker) : "aiden";
}

export interface TTSState {
  // Server state
  serverConnected: boolean;
  modelLoaded: boolean;
  modelId: string | null;
  device: string | null;

  // UI state
  mode: TTSMode;
  text: string;
  language: string;
  speaker: Speaker;
  instruction: string;
  voiceDescription: string;
  seed: number | null;

  // Voice clone
  referenceAudio: File | null;
  referenceText: string;
  cloneLowQualityMode: boolean;

  // Audio output
  audioUrl: string | null;
  audioBlob: Blob | null;

  // Loading states
  isGenerating: boolean;
  /** Cancel was pressed; waiting for the engine to stop. */
  isCancelling: boolean;
  isLoadingModel: boolean;
  /** Model being loaded by the in-flight loadModel() call. */
  loadingModelId: string | null;
  /** Download progress while a model loads; null when idle or unknown. */
  modelDownload: ModelDownloadState | null;
  error: string | null;
}

function createTTSStore() {
  let state = $state<TTSState>({
    serverConnected: false,
    modelLoaded: false,
    modelId: null,
    device: null,
    mode: "custom-voice",
    text: "",
    language: "English",
    speaker: initialSpeaker(),
    instruction: "",
    voiceDescription: "",
    seed: null,
    referenceAudio: null,
    referenceText: "",
    cloneLowQualityMode: false,
    audioUrl: null,
    audioBlob: null,
    isGenerating: false,
    isCancelling: false,
    isLoadingModel: false,
    loadingModelId: null,
    modelDownload: null,
    error: null,
  });

  let loadInFlight: Promise<void> | null = null;
  let cancelRequested = false;
  let cancelGraceTimer: ReturnType<typeof setTimeout> | null = null;

  async function checkServerHealth() {
    try {
      await ttsClient.health();
      // Learn what is loaded BEFORE announcing the connection: auto-load keys
      // on serverConnected, and must not see a stale "no model".
      await refreshModelStatus();
      state.serverConnected = true;
    } catch {
      state.serverConnected = false;
      state.modelLoaded = false;
    }
  }

  /** The engine process went away; nothing is loaded any more. */
  function markServerDisconnected() {
    state.serverConnected = false;
    state.modelLoaded = false;
    state.modelId = null;
    state.device = null;
  }

  async function refreshModelStatus() {
    try {
      const status = await ttsClient.getModelStatus();
      state.modelLoaded = status.loaded;
      state.modelId = status.model_id;
      state.device = status.device;
    } catch {
      state.modelLoaded = false;
    }
  }

  /**
   * Poll /download-progress while a model loads. The first poll waits one
   * interval, so a model that is already cached never flashes a progress bar.
   */
  function startDownloadPolling(): () => void {
    let stopped = false;
    let pollInFlight = false;
    // Rate is measured here from the byte counter rather than taken from the
    // server's speed field, which was derived from a file-count bar.
    let lastSample: { bytes: number; at: number } | null = null;
    let rate = 0;
    const timer = setInterval(async () => {
      if (stopped || pollInFlight) return;
      pollInFlight = true;
      try {
        const progress = await ttsClient.getDownloadProgress();
        if (stopped) return;
        const { done, total } = downloadByteCounts(progress);
        const exactBytes = (progress.total_bytes ?? 0) > 0;
        const now = Date.now();
        if (exactBytes && lastSample && now > lastSample.at && done >= lastSample.bytes) {
          const instant = ((done - lastSample.bytes) * 1000) / (now - lastSample.at);
          rate = rate > 0 ? rate * 0.7 + instant * 0.3 : instant;
        }
        lastSample = exactBytes ? { bytes: done, at: now } : null;
        state.modelDownload = {
          status: progress.status,
          fileName: progress.file_name ?? "",
          done,
          total,
          exactBytes,
          bytesPerSecond: exactBytes ? rate : 0,
          etaSeconds: exactBytes && rate > 0 ? Math.max(0, (total - done) / rate) : 0,
        };
      } catch {
        // Progress is informational; the load itself reports failures.
      } finally {
        pollInFlight = false;
      }
    }, MODEL_DOWNLOAD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  /**
   * Load a model. Only one load runs at a time: a call made while another is
   * in flight joins it instead of starting a second download.
   */
  function loadModel(modelId: string = "0.6b"): Promise<void> {
    if (loadInFlight) return loadInFlight;

    state.isLoadingModel = true;
    state.loadingModelId = modelId;
    state.modelDownload = null;
    state.error = null;
    const stopPolling = startDownloadPolling();

    loadInFlight = (async () => {
      try {
        await ttsClient.loadModel(modelId);
        await refreshModelStatus();
      } catch (e) {
        state.error = e instanceof Error ? e.message : "Failed to load model";
        // A failed switch can leave the server with no model at all.
        await refreshModelStatus();
      } finally {
        stopPolling();
        state.modelDownload = null;
        state.loadingModelId = null;
        state.isLoadingModel = false;
        loadInFlight = null;
      }
    })();
    return loadInFlight;
  }

  async function generate() {
    if (!state.text.trim()) {
      state.error = "Please enter some text";
      return;
    }

    // Check model compatibility with current mode
    if (!modelSupportsMode(state.modelId, state.mode)) {
      const recommended = getRecommendedModel(state.mode);
      const recommendedLabel =
        MODEL_OPTIONS.find((model) => model.id === recommended)?.label ??
        recommended.toUpperCase();
      const modeName = state.mode.replace("-", " ");
      state.error = `Current model doesn't support ${modeName}. Please load the ${recommendedLabel} model.`;
      return;
    }

    state.isGenerating = true;
    state.isCancelling = false;
    cancelRequested = false;
    state.error = null;

    // Clear previous audio
    if (state.audioUrl) {
      URL.revokeObjectURL(state.audioUrl);
      state.audioUrl = null;
    }

    try {
      let blob: Blob;
      const language = state.language.toLowerCase();
      const format = settingsStore.state.exportFormat || "wav";
      const sampleRate = format === "wav" ? settingsStore.state.wavSampleRate : null;
      const bitDepth = format === "wav" ? settingsStore.state.wavBitDepth : 16;
      const mp3Bitrate = format === "mp3" ? settingsStore.state.mp3Bitrate ?? 192 : undefined;

      switch (state.mode) {
        case "custom-voice":
          const speakerId = state.speaker.trim().split(/\s+/)[0];
          // Preset speakers are the only voices Custom Voice can render. A
          // non-preset value means a saved clone leaked in from the Voice
          // picker, so point the user at the mode that can actually use it.
          if (!PRESET_SPEAKERS.includes(speakerId as Speaker)) {
            throw new Error(
              "That saved voice can't be used in Custom Voice. Pick it under Voice → Saved to load it in Voice Clone mode."
            );
          }
          blob = await ttsClient.generateCustomVoice({
            text: state.text,
            speaker: speakerId,
            instruction: state.instruction,
            language,
            format,
            stable_lead_in: settingsStore.state.stableCustomVoiceLeadIn,
            seed: state.seed,
            sample_rate: sampleRate,
            bit_depth: bitDepth,
            mp3_bitrate: mp3Bitrate,
          });
          break;

        case "voice-clone":
          if (!state.referenceAudio) {
            throw new Error("Please upload a reference audio file");
          }
          if (!state.cloneLowQualityMode && !state.referenceText.trim()) {
            throw new Error("Please enter the reference text");
          }
          blob = await ttsClient.generateVoiceClone(
            state.text,
            state.referenceText,
            state.referenceAudio,
            {
              xVectorOnly: state.cloneLowQualityMode,
              language,
              format,
              seed: state.seed,
              sample_rate: sampleRate,
              bit_depth: bitDepth,
              mp3_bitrate: mp3Bitrate,
            }
          );
          break;

        case "voice-design":
          if (!state.voiceDescription.trim()) {
            throw new Error("Please enter a voice description");
          }
          blob = await ttsClient.generateVoiceDesign({
            text: state.text,
            voice_description: state.voiceDescription,
            language,
            format,
            stable_lead_in: settingsStore.state.stableVoiceDesignLeadIn,
            seed: state.seed,
            sample_rate: sampleRate,
            bit_depth: bitDepth,
            mp3_bitrate: mp3Bitrate,
          });
          break;
      }

      if (cancelRequested) {
        // The engine finished before it saw the cancel. The user asked to stop,
        // so do not present the take as if it had been wanted.
        console.debug("[generate] result discarded after cancel");
        return;
      }
      state.audioBlob = blob;
      state.audioUrl = URL.createObjectURL(blob);
    } catch (e) {
      if (cancelRequested || isCancellation(e)) {
        // User-initiated stop. Issue #13: the old check only matched a
        // DOMException, but the client aborted with a string, so cancelling
        // raised a false "Generation failed" banner every time.
        console.debug("[generate] cancelled by user");
      } else if (e instanceof GenerationTimeoutError) {
        state.error = `${e.message}. Try shorter text, or a smaller model — CPU-only machines are much slower.`;
      } else {
        const msg = e instanceof Error ? e.message : "Generation failed";
        console.error("[generate] Error:", e);
        state.error = msg;
      }
    } finally {
      if (cancelGraceTimer) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
      cancelRequested = false;
      state.isCancelling = false;
      state.isGenerating = false;
    }
  }

  /**
   * Stop the current generation.
   *
   * Aborting only the HTTP request left the engine computing the abandoned take
   * while the UI looked idle, and the next request queued behind it. Ask the
   * engine to stop and wait (showing "Stopping...") for it to answer the
   * pending request; give up waiting after CANCEL_GRACE_MS.
   */
  function abortGeneration() {
    if (!state.isGenerating || cancelRequested) return;
    cancelRequested = true;
    state.isCancelling = true;
    void ttsClient.cancelGeneration().catch((e) => {
      console.debug("[generate] cancel request failed:", e);
    });
    cancelGraceTimer = setTimeout(() => {
      cancelGraceTimer = null;
      ttsClient.abortGeneration();
    }, CANCEL_GRACE_MS);
  }

  function setMode(mode: TTSMode) {
    state.mode = mode;

    // Clear output from previous mode
    if (state.audioUrl) {
      URL.revokeObjectURL(state.audioUrl);
      state.audioUrl = null;
    }
    state.audioBlob = null;
    state.error = null;
  }

  function setText(text: string) {
    state.text = text;
  }

  function setLanguage(language: string) {
    state.language = language;
  }

  function setSpeaker(speaker: Speaker) {
    state.speaker = speaker;
  }

  function setInstruction(instruction: string) {
    state.instruction = instruction;
  }

  function setVoiceDescription(description: string) {
    state.voiceDescription = description;
  }

  function setSeed(seed: number | null) {
    state.seed = seed;
  }

  function setReferenceAudio(file: File | null) {
    state.referenceAudio = file;
  }

  function setReferenceText(text: string) {
    state.referenceText = text;
  }

  function setCloneLowQualityMode(enabled: boolean) {
    state.cloneLowQualityMode = enabled;
  }

  function clearError() {
    state.error = null;
  }

  function setError(message: string | null) {
    state.error = message;
  }

  function generateFilename(ext: string, now: Date = new Date()): string {
    const modeNames: Record<TTSMode, string> = {
      "custom-voice": "CustomVoice",
      "voice-clone": "VoiceClone",
      "voice-design": "VoiceDesign",
    };
    return `PrivateVoice_${modeNames[state.mode]}_${localTimestamp(now)}.${ext}`;
  }

  /**
   * Save the current output through the native save dialog. A failure is shown
   * in the error banner; it never falls back to a browser download in the app.
   */
  async function downloadAudio(): Promise<ExportOutcome | "failed" | "nothing"> {
    const blob = state.audioBlob;
    if (!blob) return "nothing";

    // The bytes are in the format they were generated in, which may differ
    // from the current setting.
    const ext = blob.type ? audioExtension(blob) : settingsStore.state.exportFormat || "wav";
    try {
      return await saveBlobAs(
        blob,
        generateFilename(ext),
        audioFilter(ext),
        settingsStore.state.exportFolder
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[export] failed:", e);
      state.error = `Export failed: ${msg}`;
      return "failed";
    }
  }

  return {
    get state() {
      return state;
    },
    checkServerHealth,
    markServerDisconnected,
    refreshModelStatus,
    loadModel,
    generate,
    abortGeneration,
    setMode,
    setText,
    setLanguage,
    setSpeaker,
    setInstruction,
    setVoiceDescription,
    setSeed,
    setReferenceAudio,
    setReferenceText,
    setCloneLowQualityMode,
    clearError,
    setError,
    downloadAudio,
  };
}

export const ttsStore = createTTSStore();

// Export helpers for UI compatibility checks
export { MODEL_CAPABILITIES, getRecommendedModel, modelSupportsMode };
