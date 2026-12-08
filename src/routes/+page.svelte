<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import { listen } from "@tauri-apps/api/event";

  // Stores
  import { ttsStore, type TTSMode, MODEL_CAPABILITIES, MODEL_OPTIONS, getRecommendedModel, modelSupportsMode } from "$lib/stores/ttsStore.svelte";
  import { appStore, type StartupPhase } from "$lib/stores/appStore.svelte";
  import { debugStore } from "$lib/stores/debugStore.svelte";
  import { settingsStore } from "$lib/stores/settingsStore.svelte";
  import { libraryStore } from "$lib/stores/libraryStore.svelte";
  import { batchStore, buildBatchItems } from "$lib/stores/batchStore.svelte";
  import { ttsClient, resolveTtsPort, PRESET_SPEAKERS, type BatchRequest, type Speaker, type SystemInfo } from "$lib/api/ttsClient";
  import { SidecarVerification } from "$lib/api/sidecarVerification";
  import { isTauri } from "$lib/utils/tauri";

  // Layout components
  import Header from "$lib/components/layout/Header.svelte";
  import Workspace from "$lib/components/layout/Workspace.svelte";
  import ModelLoadBanner from "$lib/components/layout/ModelLoadBanner.svelte";
  import EngineStoppedBanner from "$lib/components/layout/EngineStoppedBanner.svelte";

  // Input panels
  import CustomVoicePanel from "$lib/components/input/CustomVoicePanel.svelte";
  import VoiceClonePanel from "$lib/components/input/VoiceClonePanel.svelte";
  import VoiceDesignPanel from "$lib/components/input/VoiceDesignPanel.svelte";
  import BatchPanel from "$lib/components/input/BatchPanel.svelte";
  import BatchSummary from "$lib/components/input/BatchSummary.svelte";

  // Output
  import OutputPanel from "$lib/components/output/OutputPanel.svelte";

  // Library
  import LibraryDrawer from "$lib/components/library/LibraryDrawer.svelte";

  // Keep existing components
  import LoadingScreen from "$lib/components/startup/LoadingScreen.svelte";
  import DebugConsole from "$lib/components/debug/DebugConsole.svelte";
  import SettingsPanel from "$lib/components/settings/SettingsPanel.svelte";
  import HelpPanel from "$lib/components/help/HelpPanel.svelte";
  import { helpStore } from "$lib/stores/helpStore.svelte";
  import { useKeyboardShortcuts } from "$lib/hooks/useKeyboardShortcuts";
  import { modalDialog } from "$lib/actions/modalDialog";

  // Onboarding
  import Welcome from "$lib/components/onboarding/Welcome.svelte";

  const { state: ttsState } = ttsStore;
  const { state: appState } = appStore;
  const { state: batchState } = batchStore;

  // Local state
  let healthInterval: ReturnType<typeof setInterval> | null = null;
  let healthPollInFlight = false;
  let unlistenStartup: (() => void) | null = null;
  let unlistenLog: (() => void) | null = null;
  let unlistenExit: (() => void) | null = null;
  /**
   * Inside Tauri: whether the shell has verified that the listener on the port
   * is our own sidecar. Until it has, /health answering is not "ready" and the
   * access token is not sent. Null outside Tauri (browser dev), where the old
   * behaviour stays.
   */
  let sidecarVerification: SidecarVerification | null = null;
  /**
   * True once the engine has answered for the first time. From then on the
   * main window stays up: a later crash shows a banner, not the loading screen.
   */
  let startupDone = $state(false);
  /** Set when the engine process exits unexpectedly (Tauri "sidecar-exited"). */
  let engineStopped = $state<{ code: number | null } | null>(null);
  let isRestartingEngine = $state(false);
  let engineRestartError = $state<string | null>(null);
  let libraryOpen = $state(false);
  let renameTarget = $state<{ id: string; name: string } | null>(null);
  let generationStartTime = $state<number | null>(null);
  let elapsedTime = $state(0);
  let elapsedInterval: ReturnType<typeof setInterval> | null = null;
  let startupStatusAvailable = $state(true);
  let hasFetchedSystemInfo = $state(false);
  let batchMode = $state(false);

  // Component refs
  let outputPanelRef = $state<OutputPanel>();

  // Voice clone local state
  let referenceAudioBlob = $state<Blob | null>(null);
  let referenceAudioUrl = $state<string | null>(null);

  // Whisper transcription state
  let isTranscribing = $state(false);
  let transcriptionError = $state<string | null>(null);
  let translationText = $state<string | null>(null);
  let translationError = $state<string | null>(null);
  let isTranslatingText = $state(false);
  let textTranslationError = $state<string | null>(null);

  // Save notification state
  let saveNotification = $state<{ message: string; type: 'success' | 'error' } | null>(null);
  let saveNotificationTimer: ReturnType<typeof setTimeout> | null = null;

  // Local text/language state for binding
  let localText = $state(ttsState.text);
  let localLanguage = $state(ttsState.language);
  let localSpeaker = $state<string>(ttsState.speaker);
  let localInstruction = $state(ttsState.instruction);
  let localReferenceText = $state(ttsState.referenceText);
  let localVoiceDescription = $state(ttsState.voiceDescription);
  let localSeed = $state<number | null>(ttsState.seed);

  // Keyboard shortcuts
  useKeyboardShortcuts({
    onPlayPause: () => {
      outputPanelRef?.togglePlay();
    },
    onGenerate: () => {
      // In batch mode the Generate shortcut would start a single take next to
      // the batch (with whatever text is left in the editor). Batches start
      // from their own Start button only.
      if (inBatchMode || batchState.isProcessing) return;
      if (!ttsState.isGenerating && ttsState.text.trim()) {
        handleGenerate();
      }
    },
    onSave: () => {
      if (ttsState.audioUrl) {
        handleSave();
      }
    },
    onSwitchMode: (mode) => {
      handleModeChange(mode);
    },
    // Typing in a dialog must not act on the page behind it.
    isBlocked: () => overlayOpen,
    onEscape: () => {
      // Each dialog closes itself on Escape; this is only a fallback.
      if (renameTarget) {
        renameTarget = null;
      } else if (libraryOpen) {
        libraryOpen = false;
      } else if (settingsStore.isOpen) {
        settingsStore.close();
      } else if (helpStore.isOpen) {
        helpStore.close();
      }
    },
  });

  // Derived state
  // The engine is up and has told us what is loaded. Gating on this (not on a
  // startup phase string) means a phase the UI does not know cannot stall it.
  const serverUsable = $derived(startupDone && ttsState.serverConnected);
  const showOnboarding = $derived(!settingsStore.state.hasCompletedOnboarding);
  /** A modal overlay is open: the main layout is made inert and shortcuts pause. */
  const overlayOpen = $derived(
    showOnboarding || libraryOpen || !!renameTarget || settingsStore.isOpen || helpStore.isOpen
  );

  /**
   * Why the model cannot be switched now, or null. Loading another model
   * unloads the current one under any running work: a batch fails and
   * discards every finished item.
   */
  const modelLockedReason = $derived(
    batchState.isProcessing
      ? "A batch is running. Wait for it to finish, or cancel it, before switching models."
      : ttsState.isGenerating
        ? "Wait for the current generation to finish before switching models."
        : startupDone && !ttsState.serverConnected
          ? "The speech engine is not running."
          : null
  );

  function computeStatus(): 'ready' | 'generating' | 'downloading' | 'loading' | 'error' {
    if (engineStopped || ttsState.error) return 'error';
    if (ttsState.isGenerating) return 'generating';
    if (ttsState.isLoadingModel) {
      return ttsState.modelDownload?.status === 'downloading' ? 'downloading' : 'loading';
    }
    return 'ready';
  }

  const currentStatus = $derived(computeStatus());

  const voiceDesignModelLoaded = $derived(ttsState.modelId === '1.7b-design');
  const voiceCloneModelSupported = $derived(modelSupportsMode(ttsState.modelId, 'voice-clone'));
  const customVoiceModelSupported = $derived(modelSupportsMode(ttsState.modelId, 'custom-voice'));

  function getModelLabel(modelId: string): string {
    const match = MODEL_OPTIONS.find((model) => model.id === modelId);
    return match ? match.label : modelId;
  }

  function pickRecommendedModel(mode: TTSMode, info: SystemInfo | null): string {
    const isCpu = info?.device === "cpu";
    const memoryAvailable = info?.memory_available_gb ?? info?.memory_total_gb ?? 0;
    const prefersQuality = !isCpu && memoryAvailable >= 12;

    switch (mode) {
      case "voice-clone":
        return prefersQuality ? "1.7b-base" : "0.6b-base";
      case "voice-design":
        return "1.7b-design";
      case "custom-voice":
      default:
        return prefersQuality ? "1.7b" : "0.6b";
    }
  }

  const recommendedCustomModelId = $derived(pickRecommendedModel("custom-voice", debugStore.state.systemInfo));
  const recommendedCloneModelId = $derived(pickRecommendedModel("voice-clone", debugStore.state.systemInfo));
  const recommendedDesignModelId = $derived("1.7b-design");

  const recommendedCustomModelLabel = $derived(getModelLabel(recommendedCustomModelId));
  const recommendedCloneModelLabel = $derived(getModelLabel(recommendedCloneModelId));
  const recommendedDesignModelLabel = $derived(getModelLabel(recommendedDesignModelId));

  function buildRecommendedHint(info: SystemInfo | null): string {
    if (!info) return "";
    const deviceLabel = info.device_name ?? info.device;
    const memory = info.memory_available_gb ?? info.memory_total_gb;
    const memoryLabel = memory ? ` • ${memory.toFixed(1)} GB available` : "";
    return `Detected ${deviceLabel}${memoryLabel}.`;
  }

  const recommendedCloneHint = $derived(buildRecommendedHint(debugStore.state.systemInfo));
  const batchModeEnabled = $derived(settingsStore.state.enableBatchMode);
  const inBatchMode = $derived(batchModeEnabled && batchMode);

  // Sync local state from store when store changes
  $effect(() => {
    localText = ttsState.text;
  });

  $effect(() => {
    localLanguage = ttsState.language;
  });

  $effect(() => {
    localSpeaker = ttsState.speaker;
  });

  $effect(() => {
    localInstruction = ttsState.instruction;
  });

  $effect(() => {
    localReferenceText = ttsState.referenceText;
  });

  $effect(() => {
    localVoiceDescription = ttsState.voiceDescription;
  });

  $effect(() => {
    localSeed = ttsState.seed;
  });

  $effect(() => {
    if (!batchModeEnabled && batchMode) {
      batchMode = false;
    }
  });

  // Settings > Recent Cache Size. Shrinking it revokes the evicted entries' URLs.
  $effect(() => {
    libraryStore.setMaxRecent(settingsStore.state.recentCacheSize);
  });

  let libraryResetError = $state<string | null>(null);
  let libraryRetrying = $state(false);
  async function handleResetDamagedLibrary() {
    libraryResetError = null;
    const result = await libraryStore.resetDamagedIndex();
    if (!result.ok) libraryResetError = result.error;
  }

  async function handleRetryLibrary() {
    if (libraryRetrying) return;
    libraryRetrying = true;
    libraryResetError = null;
    try {
      await libraryStore.reload();
    } finally {
      libraryRetrying = false;
    }
  }

  // The ONE place that auto-loads a model: once the engine is up and the
  // Welcome dialog is closed. Welcome stores the chosen model as the default,
  // so first launch and later launches take the same path. Before this, the
  // startup poll and the Welcome dialog each started loads of their own; a
  // download could begin behind the dialog, and two models could load at once.
  // After an engine crash nothing is loaded automatically: the load may be
  // what crashed it.
  let hasAutoLoaded = $state(false);
  $effect(() => {
    if (
      serverUsable &&
      !showOnboarding &&
      settingsStore.state.autoLoadModel &&
      !ttsState.modelLoaded &&
      !ttsState.isLoadingModel &&
      !hasAutoLoaded
    ) {
      hasAutoLoaded = true;
      // Clear any stale errors from previous sessions
      ttsStore.clearError();
      // Load the user's preferred default model
      const defaultModel = settingsStore.state.defaultModel || "0.6b";
      ttsStore.loadModel(defaultModel);
    }
  });

  // Track elapsed time during generation
  $effect(() => {
    if (ttsState.isGenerating) {
      generationStartTime = Date.now();
      elapsedInterval = setInterval(() => {
        if (generationStartTime) {
          elapsedTime = (Date.now() - generationStartTime) / 1000;
        }
      }, 100);
    } else {
      if (elapsedInterval) {
        clearInterval(elapsedInterval);
        elapsedInterval = null;
      }
      generationStartTime = null;
    }
  });

  onMount(() => {
    // Settings > Show debug console on startup
    if (settingsStore.state.showDebugOnStartup) debugStore.show();

    listen<{ phase: string; message: string; progress: number }>("sidecar-startup", (event) => {
      // Only the loading screen shows these. After startup the shell keeps
      // emitting phases it guesses from log lines; they must not change state.
      if (startupDone) return;
      const { phase, message, progress } = event.payload;
      appStore.setStartupPhase(phase as StartupPhase, message);
      appStore.setStartupProgress(progress);
    }).then((unlisten) => {
      unlistenStartup = unlisten;
    });

    if (isTauri()) {
      sidecarVerification = new SidecarVerification((cmd) => invoke(cmd), listen);
      void sidecarVerification.subscribe();
    }

    listen<{ code: number | null; during_startup: boolean; message?: string }>("sidecar-exited", (event) => {
      handleEngineExited(event.payload);
    }).then((unlisten) => {
      unlistenExit = unlisten;
    });

    listen<{ level: string; message: string; timestamp: string }>("sidecar-log", (event) => {
      debugStore.addLog(event.payload);
    }).then((unlisten) => {
      unlistenLog = unlisten;
    });

    startServer();
  });

  onDestroy(() => {
    stopHealthPoll();
    if (unlistenStartup) unlistenStartup();
    if (unlistenLog) unlistenLog();
    if (unlistenExit) unlistenExit();
    sidecarVerification?.dispose();
    if (elapsedInterval) clearInterval(elapsedInterval);
  });

  async function startServer() {
    stopHealthPoll();
    try {
      if (!startupDone) {
        appStore.resetStartup("Starting Python environment...");
      }
      // A new sidecar is about to start: not verified until the shell says so.
      sidecarVerification?.reset();
      const accessToken = await invoke<string>("get_tts_access_token");
      ttsClient.setAccessToken(accessToken);
      await invoke("start_tts_server");
      // The shell may have moved the engine off 8765 if another program holds it.
      ttsClient.setPort(await resolveTtsPort((cmd) => invoke(cmd)));
      pollUntilConnected();
    } catch (e) {
      console.error("Failed to start TTS server:", e);
      if (startupDone) {
        isRestartingEngine = false;
        engineRestartError = `Restart failed: ${e}`;
      } else {
        appStore.setStartupError(`Failed to start server: ${e}`);
      }
    }
  }

  function stopHealthPoll() {
    if (healthInterval) {
      clearInterval(healthInterval);
      healthInterval = null;
    }
  }

  /**
   * Poll until the engine answers, then stop. The poll no longer loads
   * models or tracks their progress; ttsStore.loadModel does both.
   */
  function pollUntilConnected() {
    stopHealthPoll();
    const tick = async () => {
      if (healthPollInFlight) return;
      healthPollInFlight = true;
      try {
        // Inside Tauri nothing on the port is trusted until the shell has
        // verified it is our own child. check() subscribes first, then asks.
        if (sidecarVerification && !(await sidecarVerification.check())) return;
        if (!startupDone && startupStatusAvailable) {
          await showServerStartupPhase();
        }
        await ttsStore.checkServerHealth();
        if (ttsState.serverConnected && healthInterval) {
          stopHealthPoll();
          handleServerConnected();
        }
      } catch (pollErr) {
        console.debug("[health-poll] waiting for server:", pollErr);
      } finally {
        healthPollInFlight = false;
      }
    };
    healthInterval = setInterval(tick, 500);
    void tick();
  }

  /** Show the server's own startup phase on the loading screen, if it has one. */
  async function showServerStartupPhase() {
    try {
      const status = await ttsClient.getStartupStatus();
      // The poll may have been stopped while this request was in flight (the
      // engine exited, or was stopped for safety): do not overwrite that error.
      if (!healthInterval) return;
      appStore.setStartupPhase(status.phase as StartupPhase, status.message);
      appStore.setStartupProgress(status.progress);
    } catch (e) {
      if ((e as Error & { status?: number }).status === 404) {
        startupStatusAvailable = false;
      }
      // Otherwise the engine is not listening yet; the health check decides.
    }
  }

  function handleServerConnected() {
    startupDone = true;
    engineStopped = null;
    isRestartingEngine = false;
    engineRestartError = null;
    appStore.setStartupPhase("ready", "Server connected");
    appStore.setStartupProgress(100);
    if (!hasFetchedSystemInfo) {
      hasFetchedSystemInfo = true;
      debugStore.fetchSystemInfo();
    }
  }

  /**
   * The engine process exited without being asked to (sidecar-exited). The
   * shell also sends this, with a `message`, when it stopped the engine itself
   * because another program was answering on its port.
   */
  function handleEngineExited(
    payload: { code?: number | null; during_startup?: boolean; message?: string } | null
  ) {
    const code = typeof payload?.code === "number" ? payload.code : null;
    const reason = typeof payload?.message === "string" && payload.message ? payload.message : null;
    console.error(`[engine] stopped unexpectedly (exit code ${code ?? "none"})${reason ? `: ${reason}` : ""}`);
    stopHealthPoll();
    sidecarVerification?.reset();
    ttsStore.markServerDisconnected();
    if (!startupDone) {
      // Still on the loading screen: report it there, with its Retry button.
      appStore.setStartupError(
        reason ?? `The speech engine stopped unexpectedly${code === null ? "" : ` (exit code ${code})`}.`
      );
      return;
    }
    // Do not auto-load after a restart; loading a model may be what crashed it.
    hasAutoLoaded = true;
    isRestartingEngine = false;
    engineRestartError = reason;
    engineStopped = { code };
  }

  async function handleRestartEngine() {
    if (isRestartingEngine) return;
    isRestartingEngine = true;
    engineRestartError = null;
    await startServer();
  }

  function handleRetry() {
    appStore.resetStartup("Retrying...");
    startServer();
  }

  // --- New handlers for PrivateVoice ---

  function handleModeChange(mode: TTSMode) {
    ttsStore.setMode(mode);

    // Auto-load appropriate model if needed
    if (mode === 'voice-design' && ttsState.modelId !== '1.7b-design') {
      // Will show warning in VoiceDesignPanel
    }
  }

  /** Next free "Voice N" label, so saved voices get a name you can recognise. */
  function nextVoiceName(): string {
    const used = libraryStore.saved
      .map(i => /^Voice (\d+)$/.exec(i.name)?.[1])
      .filter((n): n is string => Boolean(n))
      .map(Number);
    return `Voice ${used.length ? Math.max(...used) + 1 : 1}`;
  }

  function buildLibraryItem(): import('$lib/stores/libraryStore.svelte').LibraryItem {
    const isClone = ttsState.mode === 'voice-clone';
    return {
      id: crypto.randomUUID(),
      type: isClone ? 'clone' : ttsState.mode === 'voice-design' ? 'design' : 'audio',
      name: ttsState.text.slice(0, 30) + (ttsState.text.length > 30 ? '...' : ''),
      // The library gives every entry its own object URL from the Blob passed
      // alongside. Sharing the output player's URL broke every earlier Recent
      // take as soon as the next generation revoked it.
      audioUrl: '',
      createdAt: new Date(),
      metadata: {
        speaker: ttsState.speaker,
        language: ttsState.language,
        referenceText: ttsState.referenceText || undefined,
        voiceDescription: ttsState.voiceDescription || undefined,
        modelId: ttsState.modelId ?? undefined,
        // Low-quality clones carry no transcript; restoring one must not then
        // demand a reference text the user never supplied.
        lowQualityMode: isClone ? ttsState.cloneLowQualityMode : undefined,
      }
    };
  }

  async function handleGenerate() {
    await ttsStore.generate();

    // Add to recent library if successful
    if (ttsState.audioBlob && ttsState.audioUrl) {
      libraryStore.addToRecent(buildLibraryItem(), ttsState.audioBlob);
    }
  }

  function showSaveNotification(message: string, type: 'success' | 'error') {
    if (saveNotificationTimer) clearTimeout(saveNotificationTimer);
    saveNotification = { message, type };
    saveNotificationTimer = setTimeout(() => {
      saveNotification = null;
    }, 3000);
  }

  /** A save is in flight; Cmd+S again must not start a second one. */
  let isSaving = false;

  async function handleSave() {
    if (isSaving) return;
    if (ttsState.audioBlob && ttsState.audioUrl) {
      isSaving = true;
      try {
        // Voice Clone saves carry their reference recording so the voice can be
        // reused. Use ttsState.referenceAudio — it is the WAV-converted File;
        // referenceAudioBlob may still be WebM/Opus straight from the mic.
        const referenceBlob =
          ttsState.mode === 'voice-clone' ? (ttsState.referenceAudio ?? undefined) : undefined;
        // A saved clone is kept to be reused as a voice, so name it after the
        // voice — not the sentence it happened to say. Renameable from the
        // Library. Applied only on save: Recent entries stay text-named so
        // successive unsaved takes remain distinguishable.
        const item = buildLibraryItem();
        const result = await libraryStore.saveToLibrary(
          referenceBlob ? { ...item, name: nextVoiceName() } : item,
          ttsState.audioBlob,
          referenceBlob
        );
        if (result.ok) {
          showSaveNotification('Saved to Library', 'success');
        } else {
          showSaveNotification(`Save failed: ${result.error}`, 'error');
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        showSaveNotification(`Save failed: ${msg}`, 'error');
      } finally {
        isSaving = false;
      }
    } else {
      showSaveNotification('No audio to save — generate first', 'error');
    }
  }

  function handleExport() {
    ttsStore.downloadAudio();
  }

  // Renaming a library item. Until now the Library's Edit control was wired to
  // an `onEdit` prop the drawer never passed, so a default name was permanent.

  function startRename(id: string) {
    const item =
      libraryStore.saved.find(i => i.id === id) ?? libraryStore.recent.find(i => i.id === id);
    if (item) renameTarget = { id, name: item.name };
  }

  async function commitRename() {
    if (!renameTarget) return;
    // Close the dialog before the write, so a second Enter is a no-op.
    const { id, name: rawName } = renameTarget;
    renameTarget = null;
    const name = rawName.trim();
    if (name) {
      const result = await libraryStore.updateItem(id, { name });
      if (!result.ok) showSaveNotification(`Rename failed: ${result.error}`, 'error');
    }
  }

  /** Every user-initiated model load goes through here. */
  function requestModelLoad(modelId: string) {
    if (modelLockedReason) {
      // The controls are disabled; this guards shortcuts and stale clicks.
      ttsStore.setError(modelLockedReason);
      return;
    }
    ttsStore.loadModel(modelId);
  }

  function handleLoadVoiceDesignModel() {
    requestModelLoad(recommendedDesignModelId);
  }

  function handleLoadVoiceCloneModel() {
    requestModelLoad(recommendedCloneModelId);
  }

  function handleLoadCustomVoiceModel() {
    requestModelLoad(recommendedCustomModelId);
  }

  /** Revoke the reference preview URL; this page owns it once it is handed up. */
  function releaseReferenceUrl(keep?: string) {
    if (referenceAudioUrl?.startsWith('blob:') && referenceAudioUrl !== keep) {
      URL.revokeObjectURL(referenceAudioUrl);
    }
  }

  /** Clear in the recorder: the clip must no longer be used or saved with a voice. */
  function handleReferenceAudioClear() {
    releaseReferenceUrl();
    referenceAudioUrl = null;
    referenceAudioBlob = null;
    translationText = null;
    translationError = null;
    transcriptionError = null;
    ttsStore.setReferenceAudio(null);
  }

  async function handleReferenceAudioChange(blob: Blob, url: string) {
    releaseReferenceUrl(url);
    referenceAudioBlob = blob;
    referenceAudioUrl = url;
    translationText = null;
    translationError = null;

    // Convert to WAV for the TTS server (WebView2 records WebM/Opus, model expects WAV)
    let audioFile: File;
    if (blob.type && !blob.type.includes('wav')) {
      try {
        const wavBlob = await convertBlobToWav(blob);
        audioFile = new File([wavBlob], 'reference.wav', { type: 'audio/wav' });
      } catch (e) {
        console.warn('[audio] WAV conversion failed, sending original format:', e);
        audioFile = new File([blob], 'reference.wav', { type: blob.type });
      }
    } else {
      audioFile = new File([blob], 'reference.wav', { type: 'audio/wav' });
    }
    // Cleared or replaced while converting: do not bring the old clip back.
    if (referenceAudioBlob !== blob) return;
    ttsStore.setReferenceAudio(audioFile);
  }

  /** Convert an audio Blob (WebM/Opus, etc.) to WAV using the Web Audio API. */
  async function convertBlobToWav(blob: Blob): Promise<Blob> {
    const arrayBuffer = await blob.arrayBuffer();
    const audioCtx = new AudioContext();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    await audioCtx.close();

    // Encode AudioBuffer to WAV
    const numChannels = audioBuffer.numberOfChannels;
    const sampleRate = audioBuffer.sampleRate;
    const length = audioBuffer.length;
    const bytesPerSample = 2; // 16-bit PCM
    const dataSize = length * numChannels * bytesPerSample;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    // WAV header
    const writeString = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true); // chunk size
    view.setUint16(20, 1, true);  // PCM format
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
    view.setUint16(32, numChannels * bytesPerSample, true);
    view.setUint16(34, bytesPerSample * 8, true);
    writeString(36, 'data');
    view.setUint32(40, dataSize, true);

    // Interleave channels and write 16-bit PCM samples
    let offset = 44;
    for (let i = 0; i < length; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const sample = Math.max(-1, Math.min(1, audioBuffer.getChannelData(ch)[i]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
        offset += 2;
      }
    }

    return new Blob([buffer], { type: 'audio/wav' });
  }

  function handleLanguageChange(language: string) {
    localLanguage = language;
    ttsStore.setLanguage(language);
    textTranslationError = null;
  }

  function handleTextChange(text: string) {
    localText = text;
    ttsStore.setText(text);
    textTranslationError = null;
  }

  /** Notice shown after a saved voice moves the app into Voice Clone mode. */
  let voiceProfileNotice = $state<string | null>(null);
  let voiceProfileNoticeTimer: ReturnType<typeof setTimeout> | null = null;

  function showVoiceProfileNotice(message: string) {
    if (voiceProfileNoticeTimer) clearTimeout(voiceProfileNoticeTimer);
    voiceProfileNotice = message;
    voiceProfileNoticeTimer = setTimeout(() => { voiceProfileNotice = null; }, 6000);
  }

  /**
   * Load a saved cloned voice for reuse. Qwen can only render an arbitrary
   * voice in Voice Clone mode, so this switches modes and restores the
   * reference recording and transcript the clone was made from. Text the user
   * already typed is preserved.
   */
  async function applyVoiceProfile(id: string): Promise<boolean> {
    const item =
      libraryStore.saved.find(i => i.id === id) ?? libraryStore.recent.find(i => i.id === id);
    if (!item) return false;

    // hasReferenceAudio lives in index.json but the bytes live on disk; the two
    // can diverge if the file was removed. Say so rather than doing nothing.
    const referenceBlob = await libraryStore.getReferenceBlob(id);
    if (!referenceBlob) {
      showVoiceProfileNotice(
        `"${item.name}" has no stored reference audio, so it can't be reused as a voice.`
      );
      return false;
    }

    ttsStore.setMode('voice-clone');
    // handleReferenceAudioChange revokes the previous preview URL.
    await handleReferenceAudioChange(referenceBlob, URL.createObjectURL(referenceBlob));

    ttsStore.setCloneLowQualityMode(item.metadata?.lowQualityMode ?? false);

    const transcript = item.metadata?.referenceText ?? '';
    localReferenceText = transcript;
    ttsStore.setReferenceText(transcript);

    if (item.metadata?.language) {
      handleLanguageChange(item.metadata.language);
    }

    showVoiceProfileNotice(`Loaded "${item.name}" in Voice Clone mode.`);
    return true;
  }

  function handleSpeakerChange(speaker: string, isPreset: boolean) {
    if (!isPreset) {
      // A saved clone, not a preset: its id is not a speaker. Load it as a
      // voice profile and leave the preset selection untouched.
      void applyVoiceProfile(speaker);
      return;
    }
    localSpeaker = speaker;
    ttsStore.setSpeaker(speaker as Speaker);
  }

  function handleInstructionChange(instruction: string) {
    localInstruction = instruction;
    ttsStore.setInstruction(instruction);
  }

  function handleReferenceTextChange(text: string) {
    localReferenceText = text;
    ttsStore.setReferenceText(text);
  }

  function handleCloneQualityChange(enabled: boolean) {
    ttsStore.setCloneLowQualityMode(enabled);
  }

  async function handleAutoTranscribe() {
    if (!referenceAudioBlob) return;
    isTranscribing = true;
    transcriptionError = null;
    translationError = null;
    translationText = null;
    try {
      // Auto-load Whisper if not loaded
      const status = await ttsClient.whisperStatus();
      if (!status.loaded) {
        await ttsClient.loadWhisper("base");
      }
      const file = new File([referenceAudioBlob], "reference.wav", { type: referenceAudioBlob.type || "audio/wav" });
      const transcriptResult = await ttsClient.transcribe(file, { task: "transcribe" });
      localReferenceText = transcriptResult.text;
      ttsStore.setReferenceText(transcriptResult.text);

      if (settingsStore.state.enableWhisper) {
        try {
          const translated = await ttsClient.transcribe(file, { task: "translate" });
          translationText = translated.text;
        } catch (translateErr) {
          translationError = translateErr instanceof Error
            ? translateErr.message
            : "Translation failed";
        }
      }
    } catch (e) {
      transcriptionError = e instanceof Error ? e.message : "Transcription failed";
    } finally {
      isTranscribing = false;
    }
  }

  async function handleTranslateInputText() {
    if (!settingsStore.state.enableTranslation) return;

    if (!localText.trim()) {
      textTranslationError = "Enter text to translate";
      return;
    }

    if (localLanguage === "Auto") {
      textTranslationError = "Select a target language first";
      return;
    }

    isTranslatingText = true;
    textTranslationError = null;
    try {
      const translationStatus = await ttsClient.translationStatus();
      if (!translationStatus.loaded) {
        textTranslationError = "Translation model is not loaded. Open Settings > Optional Features > Translation helpers and click Load Model.";
        return;
      }

      const result = await ttsClient.translateText(localText, localLanguage, "auto");
      localText = result.text;
      ttsStore.setText(result.text);
    } catch (e) {
      textTranslationError = e instanceof Error ? e.message : "Text translation failed";
    } finally {
      isTranslatingText = false;
    }
  }

  function handleUseTranslationAsText() {
    if (!translationText) return;
    localText = translationText;
    ttsStore.setText(translationText);
  }

  function handleDescriptionChange(description: string) {
    localVoiceDescription = description;
    ttsStore.setVoiceDescription(description);
  }

  function handleSeedChange(seed: number | null) {
    localSeed = seed;
    ttsStore.setSeed(seed);
  }

  async function handleBatchFilesAdded(files: FileList | File[]) {
    await batchStore.addFiles(files);
  }

  function handleBatchFileRemove(id: string) {
    batchStore.removeFile(id);
  }

  function handleBatchFilenameChange(id: string, value: string) {
    batchStore.updateOutputName(id, value);
  }

  async function encodeFileToBase64(file: File): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
  }

  /**
   * Set from the first click until startBatch has taken over (it sets
   * isProcessing), so a double-click during the reference-audio encoding
   * cannot start a second batch.
   */
  let batchStarting = $state(false);

  async function handleStartBatch() {
    if (batchStarting || batchState.isProcessing) return;
    batchStarting = true;
    try {
      await prepareAndStartBatch();
    } finally {
      batchStarting = false;
    }
  }

  async function prepareAndStartBatch() {
    batchStore.setError(null);

    if (!modelSupportsMode(ttsState.modelId, ttsState.mode)) {
      const recommended = getRecommendedModel(ttsState.mode);
      const label = MODEL_OPTIONS.find((model) => model.id === recommended)?.label ?? recommended;
      batchStore.setError(`Current model does not support ${ttsState.mode}. Load ${label} first.`);
      return;
    }

    if (batchState.files.length === 0) {
      batchStore.setError("Add at least one text file before processing.");
      return;
    }

    const format = settingsStore.state.exportFormat || "wav";
    const request: BatchRequest = {
      mode: ttsState.mode,
      language: localLanguage.toLowerCase(),
      format,
      seed: localSeed,
      sample_rate: format === "wav" ? settingsStore.state.wavSampleRate : null,
      bit_depth: format === "wav" ? settingsStore.state.wavBitDepth : 16,
      mp3_bitrate: format === "mp3" ? settingsStore.state.mp3Bitrate ?? 192 : undefined,
      // Unique, Unicode-safe names with the extension of the format in use now.
      items: buildBatchItems(batchState.files, format),
    };

    if (ttsState.mode === "custom-voice") {
      request.speaker = localSpeaker;
      request.instruction = localInstruction;
      request.stable_lead_in = settingsStore.state.stableCustomVoiceLeadIn;
    } else if (ttsState.mode === "voice-design") {
      request.voice_description = localVoiceDescription;
      request.stable_lead_in = settingsStore.state.stableVoiceDesignLeadIn;
      if (!localVoiceDescription.trim()) {
        batchStore.setError("Voice description is required for Voice Design batch mode.");
        return;
      }
    } else if (ttsState.mode === "voice-clone") {
      const referenceAudio = ttsState.referenceAudio;
      if (!referenceAudio) {
        batchStore.setError("Reference audio is required for Voice Clone batch mode.");
        return;
      }
      request.reference_audio_base64 = await encodeFileToBase64(referenceAudio);
      request.reference_text = localReferenceText;
      request.x_vector_only_mode = ttsState.cloneLowQualityMode;
      if (!ttsState.cloneLowQualityMode && !localReferenceText.trim()) {
        batchStore.setError("Reference transcript is required unless low-quality mode is enabled.");
        return;
      }
    }

    await batchStore.startBatch(request);
  }

  function handleCancelBatch() {
    batchStore.cancelBatch();
  }

  // Native drag and drop is off for this window (dragDropEnabled: false in
  // tauri.conf.json), so the batch drop zone gets HTML5 drop events. A file
  // dropped anywhere else would then navigate the whole webview to that file,
  // so refuse drops outside the zone. The zone handles its own events first.
  function refuseStrayDragOver(event: DragEvent) {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
  }

  function refuseStrayDrop(event: DragEvent) {
    event.preventDefault();
  }

  function handleBatchModeToggle() {
    if (!batchModeEnabled) {
      batchMode = false;
      return;
    }
    batchMode = !batchMode;
  }

  function handleOnboardingComplete(_selectedModel: string) {
    // Welcome saved the choice as the default model. The auto-load effect
    // loads it as soon as the engine is ready, which on first launch can be
    // minutes after this click.
  }
</script>

<svelte:window ondragover={refuseStrayDragOver} ondrop={refuseStrayDrop} />

<!-- Welcome/Onboarding -->
{#if showOnboarding}
  <Welcome onComplete={handleOnboardingComplete} />
{/if}

<!-- Loading Screen -->
{#if !startupDone}
  <LoadingScreen
    phase={appState.startup.phase}
    message={appState.startup.message}
    progress={appState.startup.progress}
    download={appState.download.status !== "idle" ? appState.download : null}
    onRetry={handleRetry}
  />
{/if}

<!-- Main App -->
<div
  class="h-screen flex flex-col bg-[var(--color-bg-deep)]"
  class:hidden={!startupDone}
  inert={overlayOpen}
>
  <!-- Header -->
  <Header
    currentMode={ttsState.mode}
    modelId={ttsState.modelId}
    status={currentStatus}
    statusDetail={ttsState.isGenerating ? `${elapsedTime.toFixed(1)}s` : undefined}
    isLoadingModel={ttsState.isLoadingModel}
    {modelLockedReason}
    onModeChange={handleModeChange}
    onModelChange={requestModelLoad}
    onSettingsClick={() => settingsStore.open()}
    onHelpClick={() => helpStore.open()}
  />

  <!-- The engine process died after startup -->
  {#if engineStopped}
    <EngineStoppedBanner
      code={engineStopped.code}
      restarting={isRestartingEngine}
      restartError={engineRestartError}
      onRestart={handleRestartEngine}
    />
  {/if}

  <!-- Model load, with download progress the first time a model is used -->
  {#if ttsState.isLoadingModel}
    <ModelLoadBanner
      modelLabel={getModelLabel(ttsState.loadingModelId ?? '')}
      download={ttsState.modelDownload}
    />
  {/if}

  <!-- Error Banner -->
  {#if ttsState.error}
    <div class="px-4 py-2 bg-[var(--color-error)]/10 border-b border-[var(--color-error)]/30">
      <div class="flex items-center justify-between max-w-4xl mx-auto">
        <span class="text-sm text-[var(--color-error)]">{ttsState.error}</span>
        <button
          onclick={() => ttsStore.clearError()}
          class="text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
        >
          Dismiss
        </button>
      </div>
    </div>
  {/if}

  <!-- Voice Profile Notice -->
  {#if voiceProfileNotice}
    <div class="px-4 py-2 bg-[var(--color-accent)]/10 border-b border-[var(--color-accent)]/30">
      <div class="flex items-center justify-between max-w-4xl mx-auto">
        <span class="text-sm text-[var(--color-accent)]">{voiceProfileNotice}</span>
        <button
          onclick={() => voiceProfileNotice = null}
          class="text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
        >
          Dismiss
        </button>
      </div>
    </div>
  {/if}

  <!-- Library index could not be read (never overwritten) or was restored from its backup -->
  {#if libraryStore.loadError}
    <div class="px-4 py-2 bg-[var(--color-error)]/10 border-b border-[var(--color-error)]/30" role="alert">
      <div class="flex items-center justify-between gap-4 max-w-4xl mx-auto">
        <span class="text-sm text-[var(--color-error)]">
          {#if libraryStore.loadErrorKind === 'corrupt'}
            Your voice library index is damaged, so the library is read-only and nothing in it was changed.
          {:else}
            Your voice library could not be read just now, so it is read-only and nothing in it was changed.
          {/if}
          {libraryResetError ? `(${libraryResetError})` : ''}
        </span>
        <div class="flex shrink-0 items-center gap-3">
          <button
            onclick={handleRetryLibrary}
            disabled={libraryRetrying}
            data-testid="library-retry"
            class="text-xs text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] underline disabled:opacity-50"
          >
            Try again
          </button>
          {#if libraryStore.loadErrorKind === 'corrupt'}
            <button
              onclick={handleResetDamagedLibrary}
              data-testid="library-reset-index"
              class="text-xs text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] underline"
              title="The unreadable index file is renamed and kept in the library folder; audio files are not touched."
            >
              Start a new library index
            </button>
          {/if}
        </div>
      </div>
    </div>
  {:else if libraryStore.restoredFromBackup}
    <div class="px-4 py-2 bg-[var(--color-warning)]/10 border-b border-[var(--color-warning)]/30" role="status">
      <div class="flex items-center justify-between max-w-4xl mx-auto">
        <span class="text-sm text-[var(--color-warning)]">
          Your voice library index was damaged and has been restored from its backup. Changes made just before the problem may be missing.
        </span>
        <button
          onclick={() => libraryStore.dismissRestoreNotice()}
          class="text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
        >
          Dismiss
        </button>
      </div>
    </div>
  {/if}

  <!-- Workspace -->
  <Workspace>
    {#snippet inputPanel()}
      <div class="space-y-4">
        {#if batchModeEnabled}
          <div class="flex items-center justify-between rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] p-3">
            <div>
              <p class="text-sm font-medium text-[var(--color-text-primary)]">Batch mode</p>
              <p class="text-xs text-[var(--color-text-muted)]">Use queued text files with your current voice configuration.</p>
            </div>
            <button
              class="relative w-11 h-6 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed {batchMode ? 'bg-[var(--color-accent-cyan)]' : 'bg-[var(--color-bg-hover)]'}"
              role="switch"
              aria-checked={batchMode}
              aria-label="Toggle batch mode"
              disabled={batchState.isProcessing}
              onclick={handleBatchModeToggle}
            >
              <span
                class="absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform {batchMode ? 'translate-x-5' : ''}"
              ></span>
            </button>
          </div>
        {/if}

        <!-- Voice configuration. Batch mode used to replace this outright, which
             left Voice Clone batches impossible to configure -- the reference
             audio control was gone (issue #13). It now stays put, and locks
             while a batch is running so every file gets the same voice. -->
        <div
          class:pointer-events-none={batchState.isProcessing}
          class:opacity-60={batchState.isProcessing}
        >
        {#if ttsState.mode === 'custom-voice'}
          <CustomVoicePanel
            bind:text={localText}
            bind:language={localLanguage}
            bind:speaker={localSpeaker}
            bind:instruction={localInstruction}
            bind:seed={localSeed}
            hasTranslation={settingsStore.state.enableTranslation}
            {isTranslatingText}
            {textTranslationError}
            modelSupported={customVoiceModelSupported}
            batchMode={inBatchMode}
            modelLoading={ttsState.isLoadingModel}
            {modelLockedReason}
            recommendedModelLabel={recommendedCustomModelLabel}
            currentModelId={ttsState.modelId}
            isGenerating={ttsState.isGenerating}
            {elapsedTime}
            onGenerate={handleGenerate}
            onTextChange={handleTextChange}
            onLanguageChange={handleLanguageChange}
            onSpeakerChange={handleSpeakerChange}
            onInstructionChange={handleInstructionChange}
            onSeedChange={handleSeedChange}
            onTranslateText={handleTranslateInputText}
            onLoadModel={handleLoadCustomVoiceModel}
          />
        {:else if ttsState.mode === 'voice-clone'}
          <VoiceClonePanel
            bind:text={localText}
            bind:language={localLanguage}
            bind:referenceText={localReferenceText}
            bind:seed={localSeed}
            {referenceAudioUrl}
            {referenceAudioBlob}
            lowQualityMode={ttsState.cloneLowQualityMode}
            modelSupported={voiceCloneModelSupported}
            batchMode={inBatchMode}
            modelLoading={ttsState.isLoadingModel}
            {modelLockedReason}
            recommendedModelLabel={recommendedCloneModelLabel}
            recommendedModelHint={recommendedCloneHint}
            isGenerating={ttsState.isGenerating}
            {elapsedTime}
            hasWhisper={settingsStore.state.enableWhisper}
            hasTranslation={settingsStore.state.enableWhisper}
            canTranslateText={settingsStore.state.enableTranslation}
            {isTranscribing}
            {transcriptionError}
            {translationText}
            {translationError}
            {isTranslatingText}
            {textTranslationError}
            onGenerate={handleGenerate}
            onTextChange={handleTextChange}
            onLanguageChange={handleLanguageChange}
            onReferenceTextChange={handleReferenceTextChange}
            onReferenceAudioChange={handleReferenceAudioChange}
            onReferenceAudioClear={handleReferenceAudioClear}
            onAutoTranscribe={handleAutoTranscribe}
            onUseTranslation={handleUseTranslationAsText}
            onTranslateText={handleTranslateInputText}
            onLowQualityModeChange={handleCloneQualityChange}
            onSeedChange={handleSeedChange}
            onLoadModel={handleLoadVoiceCloneModel}
          />
        {:else if ttsState.mode === 'voice-design'}
          <VoiceDesignPanel
            bind:text={localText}
            bind:language={localLanguage}
            bind:voiceDescription={localVoiceDescription}
            bind:seed={localSeed}
            hasTranslation={settingsStore.state.enableTranslation}
            {isTranslatingText}
            {textTranslationError}
            isGenerating={ttsState.isGenerating}
            {elapsedTime}
            modelLoaded={voiceDesignModelLoaded}
            batchMode={inBatchMode}
            modelLoading={ttsState.isLoadingModel}
            {modelLockedReason}
            recommendedModelLabel={recommendedDesignModelLabel}
            onGenerate={handleGenerate}
            onLoadModel={handleLoadVoiceDesignModel}
            onTextChange={handleTextChange}
            onLanguageChange={handleLanguageChange}
            onDescriptionChange={handleDescriptionChange}
            onSeedChange={handleSeedChange}
            onTranslateText={handleTranslateInputText}
          />
        {/if}
        </div>

        {#if inBatchMode}
          <BatchSummary
            mode={ttsState.mode}
            modelId={ttsState.modelId}
            modelLabel={MODEL_OPTIONS.find((m) => m.id === ttsState.modelId)?.label ?? (ttsState.modelId ?? 'None')}
            speaker={localSpeaker}
            instruction={localInstruction}
            voiceDescription={localVoiceDescription}
            referenceAudioName={ttsState.referenceAudio?.name ?? null}
            lowQualityMode={ttsState.cloneLowQualityMode}
            language={localLanguage}
            format={settingsStore.state.exportFormat || 'wav'}
            sampleRate={(settingsStore.state.exportFormat || 'wav') === 'wav' ? settingsStore.state.wavSampleRate : null}
            bitDepth={settingsStore.state.wavBitDepth}
            seed={localSeed}
          />

          <BatchPanel
            files={batchState.files}
            isProcessing={batchState.isProcessing}
            starting={batchStarting}
            progress={batchState.progress}
            resultsCount={batchState.results.length}
            error={batchState.error}
            format={settingsStore.state.exportFormat || 'wav'}
            onAddFiles={handleBatchFilesAdded}
            onRemoveFile={handleBatchFileRemove}
            onOutputNameChange={handleBatchFilenameChange}
            onOutputNameCommit={(id) => batchStore.commitOutputName(id)}
            onStart={handleStartBatch}
            onCancel={handleCancelBatch}
            onDownload={() => batchStore.downloadResults()}
          />
        {/if}
      </div>
    {/snippet}

    {#snippet outputPanel()}
      {#if inBatchMode}
        <div class="h-full flex flex-col justify-center">
          <div class="max-w-xl mx-auto w-full rounded-xl border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] p-6 space-y-4">
            <div>
              <h3 class="text-lg font-semibold text-[var(--color-text-primary)]">Batch Progress</h3>
              <p class="text-sm text-[var(--color-text-muted)] mt-1">
                {batchState.progress.completed}/{batchState.progress.total} completed
              </p>
            </div>

            <div class="h-2 rounded-full bg-[var(--color-bg-surface)] overflow-hidden">
              <div
                class="h-full bg-[var(--color-accent)] transition-all duration-300"
                style={`width: ${
                  batchState.progress.total > 0
                    ? Math.round((batchState.progress.completed / batchState.progress.total) * 100)
                    : 0
                }%`}
              ></div>
            </div>

            {#if batchState.progress.current_item}
              <p class="text-sm text-[var(--color-text-secondary)] truncate" title={batchState.progress.current_item}>
                Current: {batchState.progress.current_item}
              </p>
            {/if}

            <div class="flex items-center gap-2">
              <span class="inline-flex px-2 py-1 rounded-full text-xs bg-[var(--color-bg-surface)] text-[var(--color-text-muted)] uppercase">
                {batchState.progress.status}
              </span>
              {#if batchState.results.length > 0}
                <button
                  class="px-3 py-2 rounded-lg bg-[var(--color-accent)] text-[var(--color-on-accent)] text-sm font-medium hover:bg-[var(--color-accent-hover)]"
                  onclick={() => batchStore.downloadResults()}
                >
                  Download ZIP
                </button>
              {/if}
            </div>
          </div>
        </div>
      {:else}
        <OutputPanel
          bind:this={outputPanelRef}
          audioUrl={ttsState.audioUrl ?? undefined}
          isGenerating={ttsState.isGenerating}
          isCancelling={ttsState.isCancelling}
          {elapsedTime}
          generatingText={ttsState.text}
          onRegenerate={handleGenerate}
          onSave={handleSave}
          onExport={handleExport}
          onCancel={() => ttsStore.abortGeneration()}
        />
      {/if}
    {/snippet}
  </Workspace>

  <!-- Save Notification Toast -->
  {#if saveNotification}
    <div
      class="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg text-sm font-medium shadow-lg transition-all
        {saveNotification.type === 'success'
          ? 'bg-emerald-500 text-neutral-950'
          : 'bg-red-700 text-white'}"
    >
      {saveNotification.message}
    </div>
  {/if}

  <!-- Library Button (floating) -->
  <button
    onclick={() => libraryOpen = true}
    class="fixed bottom-4 left-4 p-3 rounded-xl bg-[var(--color-bg-elevated)] border border-[var(--color-border-default)] text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] hover:border-[var(--color-border-strong)] transition-all z-30"
    title="Voice Library"
  >
    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
    </svg>
  </button>

  <!-- Debug Button (floating) -->
  <button
    onclick={() => debugStore.toggleVisibility()}
    class="fixed bottom-4 right-4 p-3 rounded-xl bg-[var(--color-bg-elevated)] border border-[var(--color-border-default)] text-[var(--color-text-muted)] hover:text-[var(--color-accent)] hover:border-[var(--color-accent)] transition-all z-30"
    title="Toggle Debug Console"
  >
    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4" />
    </svg>
  </button>
</div>

<!-- Library Drawer -->
<LibraryDrawer
  isOpen={libraryOpen}
  onClose={() => libraryOpen = false}
  onUseVoice={async (id) => {
    const item = libraryStore.saved.find(i => i.id === id) ?? libraryStore.recent.find(i => i.id === id);
    if (!item) { libraryOpen = false; return; }

    // A clone that kept its reference recording is a reusable voice; load it as
    // one. Anything else just restores the settings it was generated with.
    if (item.type === 'clone' && await applyVoiceProfile(id)) {
      libraryOpen = false;
      return;
    }

    // Set mode from item type
    const modeMap = { clone: 'voice-clone', design: 'voice-design', audio: 'custom-voice' } as const;
    ttsStore.setMode(modeMap[item.type]);

    // Restore metadata. Only presets are valid speakers — a clone's stored
    // speaker may be a library id from before this was guarded.
    if (item.metadata?.speaker && PRESET_SPEAKERS.includes(item.metadata.speaker as Speaker)) {
      ttsStore.setSpeaker(item.metadata.speaker as Speaker);
    }
    if (item.metadata?.language) ttsStore.setLanguage(item.metadata.language);
    if (item.metadata?.voiceDescription) ttsStore.setVoiceDescription(item.metadata.voiceDescription);
    if (item.metadata?.referenceText) ttsStore.setReferenceText(item.metadata.referenceText);

    // Restore text from item name (truncated, but best we have)
    ttsStore.setText(item.name.replace(/\.\.\.$/,''));

    libraryOpen = false;
  }}
  onEditItem={startRename}
/>

<!-- Rename a library item -->
{#if renameTarget}
  <div class="fixed inset-0 z-[60] flex items-center justify-center bg-black/50">
    <!-- Escape cancels the rename only (the dialog claims it), not the Library behind it. -->
    <div
      class="w-80 rounded-xl bg-[var(--color-bg-elevated)] border border-[var(--color-border-default)] p-4 space-y-3"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rename-title"
      use:modalDialog={{ onClose: () => (renameTarget = null), initialFocus: 'input' }}
    >
      <h2 id="rename-title" class="text-sm font-medium text-[var(--color-text-primary)]">Rename</h2>
      <input
        aria-label="New name"
        bind:value={renameTarget.name}
        onkeydown={(e) => {
          if (e.key === 'Enter') commitRename();
        }}
        class="w-full px-3 py-2 rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border-subtle)] text-sm text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-accent)]"
      />
      <div class="flex justify-end gap-2">
        <button
          class="px-3 py-1.5 text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]"
          onclick={() => renameTarget = null}
        >
          Cancel
        </button>
        <button
          class="px-3 py-1.5 text-sm rounded-lg bg-[var(--color-accent)] text-[var(--color-on-accent)] hover:bg-[var(--color-accent-hover)]"
          onclick={commitRename}
        >
          Save
        </button>
      </div>
    </div>
  </div>
{/if}

<!-- Debug Console -->
<DebugConsole />

<!-- Settings Panel -->
<SettingsPanel />

<!-- Help Panel -->
<HelpPanel />
