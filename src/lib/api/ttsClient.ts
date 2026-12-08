/**
 * HTTP client for the TTS sidecar server.
 */

/**
 * Port the sidecar listens on unless the shell had to pick another one.
 *
 * The shell falls back to 8766..8770 when 8765 is held by an unrelated
 * process, and reports the port it chose through the `get_tts_port` command
 * (see resolveTtsPort). Always 127.0.0.1, never "localhost": localhost can
 * resolve to ::1 first, where nothing listens.
 */
export const DEFAULT_TTS_PORT = 8765;

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * Ask the Tauri shell which port the sidecar uses.
 *
 * Never throws: outside Tauri, on an IPC failure or on a nonsensical answer it
 * returns the default port, which is what the server uses in every case except
 * a port collision.
 */
export async function resolveTtsPort(
  invokeFn: (cmd: string) => Promise<unknown>
): Promise<number> {
  try {
    const port = await invokeFn("get_tts_port");
    return isValidPort(port) ? port : DEFAULT_TTS_PORT;
  } catch {
    return DEFAULT_TTS_PORT;
  }
}

export interface HealthResponse {
  status: string;
  version: string;
}

export interface ModelStatus {
  loaded: boolean;
  model_id: string | null;
  device: string | null;
  memory: {
    device: string;
    total_gb: number;
    available_gb: number;
  };
}

export interface StartupStatus {
  phase: string;
  message: string;
  progress: number;
}

export interface DownloadProgress {
  status: "idle" | "downloading" | "complete" | "error";
  file_name: string;
  bytes_downloaded: number;
  bytes_total: number;
  speed_mbps: number;
  eta: number;
  /** Byte-accurate progress. Newer servers only; 0 when unknown. */
  downloaded_bytes?: number;
  total_bytes?: number;
}

/**
 * Bytes done and expected for a download, preferring the byte-accurate fields.
 *
 * `bytes_downloaded`/`bytes_total` come from a tqdm hook that can count files
 * rather than bytes, so they are only a fallback for servers that do not
 * report `total_bytes`.
 */
export function downloadByteCounts(p: DownloadProgress): { done: number; total: number } {
  const total = p.total_bytes ?? 0;
  if (total > 0) {
    return { done: Math.min(p.downloaded_bytes ?? 0, total), total };
  }
  return { done: p.bytes_downloaded ?? 0, total: p.bytes_total ?? 0 };
}

export interface SystemInfo {
  python_version: string;
  torch_version: string;
  device: string;
  device_name: string;
  memory_total_gb: number;
  memory_available_gb: number;
  cache_dir: string;
  supported_mp3_bitrates?: number[];
}

export interface LogEntry {
  level: string;
  message: string;
  timestamp: string;
}

export interface SpeakerInfo {
  name: string;
  description: string;
  native_language: string;
  personality: string;
  gender: string;
}

export interface CustomVoiceRequest {
  text: string;
  speaker: string;
  instruction?: string;
  language?: string;
  format?: string;
  stable_lead_in?: boolean;
  seed?: number | null;
  sample_rate?: number | null;
  bit_depth?: number;
  /** kbps, used when format is mp3 (128, 192, 256 or 320). */
  mp3_bitrate?: number;
}

export interface VoiceDesignRequest {
  text: string;
  voice_description: string;
  language?: string;
  format?: string;
  stable_lead_in?: boolean;
  seed?: number | null;
  sample_rate?: number | null;
  bit_depth?: number;
  /** kbps, used when format is mp3 (128, 192, 256 or 320). */
  mp3_bitrate?: number;
}

export interface VoiceCloneRequestOptions {
  xVectorOnly?: boolean;
  language?: string;
  format?: string;
  seed?: number | null;
  sample_rate?: number | null;
  bit_depth?: number;
  /** kbps, used when format is mp3 (128, 192, 256 or 320). */
  mp3_bitrate?: number;
}

export interface BatchItem {
  text: string;
  output_filename: string;
}

export interface BatchRequest {
  mode: "custom-voice" | "voice-clone" | "voice-design";
  language?: string;
  format?: string;
  mp3_bitrate?: number;
  seed?: number | null;
  sample_rate?: number | null;
  bit_depth?: number;
  speaker?: string;
  instruction?: string;
  voice_description?: string;
  stable_lead_in?: boolean;
  reference_text?: string;
  reference_audio_base64?: string | null;
  x_vector_only_mode?: boolean;
  items: BatchItem[];
}

export interface BatchProgress {
  total: number;
  completed: number;
  current_item: string;
  status: string;
}

export interface WhisperStatus {
  loaded: boolean;
  model_size: string | null;
  device: string;
}

export interface WhisperModelInfo {
  size: string;
  parameters: string;
  download_size_mb: number;
}

export interface TranslationStatus {
  loaded: boolean;
  model_key: string | null;
  model_id: string | null;
  device: string;
}

export interface TranslationModelInfo {
  key: string;
  label: string;
  model_id: string;
  parameters: string;
  download_size_mb: number;
}

export interface TranscriptionResult {
  text: string;
  language: string;
  confidence: number;
  duration_seconds: number;
}

export type TranscriptionTask = "transcribe" | "translate";

export interface TranslateTextResult {
  text: string;
  source_language: string;
  target_language: string;
}

export const PRESET_SPEAKERS = [
  "aiden",
  "dylan",
  "eric",
  "ono_anna",
  "ryan",
  "serena",
  "sohee",
  "uncle_fu",
  "vivian",
] as const;

export type Speaker = (typeof PRESET_SPEAKERS)[number];

/**
 * Ceiling for a single generation request.
 *
 * Issue #13: this was 5 minutes and was also applied to whole batches. A
 * CPU-only machine takes 4-5 minutes for ONE item, so a batch aborted during
 * item 2 while the server kept generating for another 25 minutes. Batches now
 * opt out of the total cap entirely (batchStore runs a stall watchdog off the
 * progress poll); single generations keep a generous ceiling purely to stop the
 * UI hanging forever.
 */
export const SINGLE_GENERATION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

/** The user asked to stop. Not an error condition — callers should stay quiet. */
export class GenerationCancelledError extends Error {
  constructor(message = "Generation cancelled") {
    super(message);
    this.name = "GenerationCancelledError";
  }
}

/** The client gave up waiting. Distinct from a cancellation: the user gets told. */
export class GenerationTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`Generation timed out after ${Math.round(timeoutMs / 60000)} minutes`);
    this.name = "GenerationTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * A non-2xx answer from the server, carrying its status and its `detail` text.
 *
 * 409 (busy), 413 (upload too large) and 422 (text too long, too many batch
 * items) carry a human-readable `detail` that is shown to the user as-is.
 */
export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Status the server uses for a request it stopped because it was cancelled. */
const CANCELLED_STATUS = 499;

/** Shown when a 409/413/422 response arrives without a readable `detail`. */
const STATUS_FALLBACKS: Record<number, string> = {
  409: "The speech engine is busy with another task. Wait for it to finish, then try again.",
  413: "The upload is too large for the speech engine.",
  422: "The speech engine rejected the request as too large or invalid.",
};

/**
 * True when a rejection represents a deliberate stop rather than a failure.
 *
 * Covers the bare `abort()` DOMException as well, so a caller that aborts
 * without a reason is still handled correctly.
 */
export function isCancellation(e: unknown): boolean {
  if (e instanceof GenerationCancelledError) return true;
  return e instanceof DOMException && e.name === "AbortError";
}

type RequestKind = "single" | "batch";

class TTSClient {
  private port: number = DEFAULT_TTS_PORT;
  private authToken: string | null = null;
  /**
   * Whether the process on the port is known to be our own sidecar. Inside
   * Tauri this is false until the shell has verified the listener (the
   * `sidecar-ready` event or `is_tts_server_verified`); until then the access
   * token is never sent, so a squatter on the port cannot capture it. Outside
   * Tauri there is nothing to verify against and it stays true.
   */
  private serverVerified = true;
  /**
   * One controller per kind of request. A single generation started while a
   * batch runs (Cmd+Enter with leftover text) used to replace the batch's
   * controller, so Cancel and the stall watchdog aborted the wrong request.
   */
  private controllers: Record<RequestKind, AbortController | null> = {
    single: null,
    batch: null,
  };

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get currentPort(): number {
    return this.port;
  }

  /** Point the client at the port the shell reported. Invalid values fall back to the default. */
  setPort(port: unknown): number {
    this.port = isValidPort(port) ? port : DEFAULT_TTS_PORT;
    return this.port;
  }

  setAccessToken(token: string | null): void {
    const trimmed = token?.trim();
    this.authToken = trimmed ? trimmed : null;
  }

  /** See serverVerified. Set false before starting the sidecar, true once verified. */
  setServerVerified(verified: boolean): void {
    this.serverVerified = verified;
  }

  get isServerVerified(): boolean {
    return this.serverVerified;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.authToken || !this.serverVerified) {
      if (Object.keys(init).length === 0) {
        return fetch(`${this.baseUrl}${path}`);
      }
      return fetch(`${this.baseUrl}${path}`, init);
    }

    const headers = new Headers(init.headers);
    headers.set("X-API-Key", this.authToken);
    return fetch(`${this.baseUrl}${path}`, { ...init, headers });
  }

  /**
   * Run a generation request under its own AbortController. Pass `null` as the
   * timeout to skip the total-time cap.
   *
   * The timer closes over the LOCAL controller, and the slot is cleared only if
   * it still holds this request's controller. Clearing it unconditionally let a
   * finishing request wipe a newer request's controller, which then could not
   * be cancelled.
   */
  private async withGenerationSignal<T>(
    kind: RequestKind,
    timeoutMs: number | null,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    this.controllers[kind] = controller;

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    if (timeoutMs !== null) {
      timeoutId = setTimeout(
        () => controller.abort(new GenerationTimeoutError(timeoutMs)),
        timeoutMs
      );
    }
    try {
      return await run(controller.signal);
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (this.controllers[kind] === controller) this.controllers[kind] = null;
    }
  }

  private abortKind(kind: RequestKind): void {
    // Abort with a real Error. Passing a string made fetch reject with that
    // string, which is neither an Error nor a DOMException, so every caller's
    // catch fell through to a hardcoded "...failed" message (issue #13).
    this.controllers[kind]?.abort(new GenerationCancelledError());
    this.controllers[kind] = null;
  }

  /** Stop waiting for the current single generation (not a running batch). */
  abortGeneration(): void {
    this.abortKind("single");
  }

  /** Stop waiting for the current batch (not a single generation). */
  abortBatch(): void {
    this.abortKind("batch");
  }

  /**
   * Turn a non-2xx response into the error a caller should see.
   *
   * 499, or 409 whose detail is "cancelled", means the server stopped the work
   * because it was asked to; that is a cancellation, not a failure.
   */
  private async errorFrom(res: Response, fallback: string): Promise<Error> {
    const statusFallback = STATUS_FALLBACKS[res.status] ?? fallback;
    const message = await this.readErrorMessage(res, statusFallback);
    if (res.status === CANCELLED_STATUS) return new GenerationCancelledError();
    if (res.status === 409 && message.trim().toLowerCase() === "cancelled") {
      return new GenerationCancelledError();
    }
    return new ApiError(message, res.status);
  }

  private async readErrorMessage(res: Response, fallback: string): Promise<string> {
    try {
      const data = await res.json();
      const detail = (data as { detail?: unknown })?.detail;
      if (typeof detail === "string") return detail;
      if (Array.isArray(detail)) {
        const messages = detail
          .map((item) => {
            if (!item) return null;
            if (typeof item === "string") return item;
            if (typeof item === "object" && "msg" in item) {
              const msg = (item as { msg?: string }).msg;
              return msg ?? null;
            }
            return null;
          })
          .filter(Boolean);
        if (messages.length) return messages.join("; ");
      }
      if (detail && typeof detail === "object") {
        const obj = detail as Record<string, unknown>;
        if (typeof obj.message === "string") return obj.message;
        if (typeof obj.msg === "string") return obj.msg;
        return JSON.stringify(detail);
      }
      if (detail) return String(detail);
      return fallback;
    } catch {
      return fallback;
    }
  }

  // ============================================================================
  // Health & Status
  // ============================================================================

  async health(): Promise<HealthResponse> {
    const res = await this.request("/health");
    if (!res.ok) throw new Error("Server not available");
    return res.json();
  }

  async getStartupStatus(): Promise<StartupStatus> {
    const res = await this.request("/startup-status");
    if (!res.ok) {
      const error = new Error("Failed to get startup status") as Error & { status?: number };
      error.status = res.status;
      throw error;
    }
    return res.json();
  }

  async getDownloadProgress(): Promise<DownloadProgress> {
    const res = await this.request("/download-progress");
    if (!res.ok) throw new Error("Failed to get download progress");
    return res.json();
  }

  async getModelStatus(): Promise<ModelStatus> {
    const res = await this.request("/model-status");
    if (!res.ok) throw new Error("Failed to get model status");
    return res.json();
  }

  // ============================================================================
  // Debug & System Info
  // ============================================================================

  async getSystemInfo(): Promise<SystemInfo> {
    const res = await this.request("/system-info");
    if (!res.ok) throw new Error("Failed to get system info");
    return res.json();
  }

  async getLogs(count: number = 100, level?: string): Promise<LogEntry[]> {
    const params = new URLSearchParams({ count: count.toString() });
    if (level) params.append("level", level);

    const res = await this.request(`/logs?${params}`);
    if (!res.ok) throw new Error("Failed to get logs");
    return res.json();
  }

  // ============================================================================
  // Speaker & Voice Info
  // ============================================================================

  async getSpeakers(): Promise<string[]> {
    const res = await this.request("/speakers");
    if (!res.ok) throw new Error("Failed to get speakers");
    const data = await res.json();
    return data.speakers;
  }

  async getSpeakersInfo(): Promise<SpeakerInfo[]> {
    const res = await this.request("/speakers-info");
    if (!res.ok) throw new Error("Failed to get speaker info");
    return res.json();
  }

  async getLanguages(): Promise<string[]> {
    const res = await this.request("/languages");
    if (!res.ok) throw new Error("Failed to get languages");
    const data = await res.json();
    return data.languages;
  }

  // ============================================================================
  // Model Management
  // ============================================================================

  async loadModel(modelId: string = "0.6b"): Promise<void> {
    const res = await this.request("/load-model", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: modelId }),
    });
    if (!res.ok) {
      throw await this.errorFrom(res, "Failed to load model");
    }
  }

  async unloadModel(): Promise<void> {
    const res = await this.request("/unload-model", {
      method: "POST",
    });
    if (!res.ok) throw await this.errorFrom(res, "Failed to unload model");
  }

  // ============================================================================
  // Generation
  // ============================================================================

  async generateCustomVoice(request: CustomVoiceRequest): Promise<Blob> {
    return this.withGenerationSignal("single", SINGLE_GENERATION_TIMEOUT_MS, async (signal) => {
      const res = await this.request("/generate/custom-voice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal,
      });
      if (!res.ok) {
        throw await this.errorFrom(res, "Failed to generate audio");
      }
      return res.blob();
    });
  }

  async generateVoiceClone(
    text: string,
    referenceText: string,
    referenceAudio: File,
    options?: VoiceCloneRequestOptions
  ): Promise<Blob> {
    const formData = new FormData();
    formData.append("text", text);
    formData.append("reference_text", referenceText ?? "");
    formData.append("reference_audio", referenceAudio);
    formData.append("x_vector_only_mode", options?.xVectorOnly ? "true" : "false");
    if (options?.language) formData.append("language", options.language);
    if (options?.format) formData.append("format", options.format);
    if (typeof options?.seed === "number") formData.append("seed", options.seed.toString());
    if (typeof options?.sample_rate === "number") {
      formData.append("sample_rate", options.sample_rate.toString());
    }
    if (typeof options?.bit_depth === "number") {
      formData.append("bit_depth", options.bit_depth.toString());
    }
    if (typeof options?.mp3_bitrate === "number") {
      formData.append("mp3_bitrate", options.mp3_bitrate.toString());
    }

    return this.withGenerationSignal("single", SINGLE_GENERATION_TIMEOUT_MS, async (signal) => {
      const res = await this.request("/generate/voice-clone", {
        method: "POST",
        body: formData,
        signal,
      });
      if (!res.ok) {
        throw await this.errorFrom(res, "Failed to generate audio");
      }
      return res.blob();
    });
  }

  async generateVoiceDesign(request: VoiceDesignRequest): Promise<Blob> {
    return this.withGenerationSignal("single", SINGLE_GENERATION_TIMEOUT_MS, async (signal) => {
      const res = await this.request("/generate/voice-design", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal,
      });
      if (!res.ok) {
        throw await this.errorFrom(res, "Failed to generate audio");
      }
      return res.blob();
    });
  }

  async generateBatch(request: BatchRequest): Promise<Blob> {
    // No total cap: batch length is proportional to item count, so a fixed
    // budget is always wrong. batchStore's stall watchdog owns liveness here.
    return this.withGenerationSignal("batch", null, async (signal) => {
      const res = await this.request("/generate/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal,
      });
      if (!res.ok) {
        throw await this.errorFrom(res, "Failed to generate batch");
      }
      return res.blob();
    });
  }

  async getBatchProgress(): Promise<BatchProgress> {
    const res = await this.request("/batch-progress");
    if (!res.ok) throw new Error("Failed to get batch progress");
    return res.json();
  }

  /**
   * Ask the server to stop the running generation or batch.
   *
   * Aborting the fetch alone only stops the UI from waiting; the engine would
   * keep computing and the next request would queue behind it.
   */
  async cancelGeneration(): Promise<void> {
    const res = await this.request("/cancel-generation", { method: "POST" });
    if (!res.ok) throw new Error("Failed to cancel generation");
  }

  /** Same request as cancelGeneration; kept for the batch store's call sites. */
  async cancelBatch(): Promise<void> {
    return this.cancelGeneration();
  }

  // ============================================================================
  // Whisper Transcription
  // ============================================================================

  async whisperStatus(): Promise<WhisperStatus> {
    const res = await this.request("/whisper-status");
    if (!res.ok) throw new Error("Failed to get Whisper status");
    return res.json();
  }

  async whisperModels(): Promise<WhisperModelInfo[]> {
    const res = await this.request("/whisper-models");
    if (!res.ok) throw new Error("Failed to get Whisper models");
    return res.json();
  }

  async loadWhisper(modelSize: string = "base"): Promise<void> {
    const res = await this.request("/load-whisper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_size: modelSize }),
    });
    if (!res.ok) {
      throw await this.errorFrom(res, "Failed to load Whisper model");
    }
  }

  async unloadWhisper(): Promise<void> {
    const res = await this.request("/unload-whisper", {
      method: "POST",
    });
    if (!res.ok) throw new Error("Failed to unload Whisper model");
  }

  async translationStatus(): Promise<TranslationStatus> {
    const res = await this.request("/translation-status");
    if (!res.ok) throw new Error("Failed to get translation status");
    return res.json();
  }

  async translationModels(): Promise<TranslationModelInfo[]> {
    const res = await this.request("/translation-models");
    if (!res.ok) throw new Error("Failed to get translation models");
    return res.json();
  }

  async loadTranslation(modelKey: string = "nllb-600m"): Promise<void> {
    const res = await this.request("/load-translation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_key: modelKey }),
    });
    if (!res.ok) {
      throw await this.errorFrom(res, "Failed to load translation model");
    }
  }

  async unloadTranslation(): Promise<void> {
    const res = await this.request("/unload-translation", {
      method: "POST",
    });
    if (!res.ok) throw new Error("Failed to unload translation model");
  }

  async transcribe(
    audioFile: File | Blob,
    options?: { task?: TranscriptionTask },
  ): Promise<TranscriptionResult> {
    const formData = new FormData();
    const file = audioFile instanceof File
      ? audioFile
      : new File([audioFile], "audio.wav", { type: audioFile.type || "audio/wav" });
    formData.append("audio", file);
    if (options?.task) {
      formData.append("task", options.task);
    }

    const res = await this.request("/transcribe", {
      method: "POST",
      body: formData,
    });
    if (!res.ok) {
      throw await this.errorFrom(res, "Failed to transcribe audio");
    }
    return res.json();
  }

  async translateText(
    text: string,
    targetLanguage: string,
    sourceLanguage: string = "auto",
  ): Promise<TranslateTextResult> {
    const res = await this.request("/translate-text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        target_language: targetLanguage,
        source_language: sourceLanguage,
      }),
    });
    if (!res.ok) {
      throw await this.errorFrom(res, "Failed to translate text");
    }
    return res.json();
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  async shutdown(): Promise<void> {
    await this.request("/shutdown", { method: "POST" });
  }
}

export const ttsClient = new TTSClient();
