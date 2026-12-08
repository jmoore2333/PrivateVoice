import type { Page, Route } from '@playwright/test';

/**
 * Shared Tauri + API mocks for the E2E suite.
 *
 * These used to live in production.spec.ts. They are here because a spec must
 * never import another spec: playwright.config.ts uses testDir './e2e' with the
 * default testMatch, so importing production.spec.ts would execute its
 * test.describe() blocks during collection of the importing file and attribute
 * its tests to the wrong place. helpers.ts does not match testMatch.
 */

export interface MockServerState {
  modelLoaded: boolean;
  modelId: string | null;
  device: string;
  whisperLoaded: boolean;
  translationLoaded: boolean;
  translationModelKey: string | null;
}

export const defaultMockState: MockServerState = {
  modelLoaded: true,
  modelId: '0.6b',
  device: 'mps',
  whisperLoaded: false,
  translationLoaded: false,
  translationModelKey: null,
};

/** Generate a minimal valid WAV file (44-byte header + short silence) */
export function makeWavBytes(): Uint8Array {
  const sampleRate = 24000;
  const numSamples = 2400; // 0.1 seconds (keep it small for tests)
  const dataSize = numSamples * 2; // 16-bit samples
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // RIFF header
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + dataSize, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"

  // fmt chunk
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true); // chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample

  // data chunk
  bytes.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, dataSize, true);
  // Silence (zeros) — ArrayBuffer is zero-initialized

  return bytes;
}

export interface MockOptions {
  /** Hold every /load-model response this long, so a test can watch the load. */
  loadModelDelayMs?: number;
  /**
   * /download-progress payloads served in order while a test runs; the last
   * one repeats. Defaults to a single idle payload.
   */
  downloadProgress?: Record<string, unknown>[];
  /**
   * Files in the mocked file system, keyed by path. Library files live under
   * the app data folder as "library/index.json", "library/<id>.wav", ...;
   * exports are stored under the absolute path the save dialog returned.
   * Strings are stored as UTF-8.
   */
  files?: Record<string, string | number[]>;
  /** Make every plugin:fs call fail, like an unreadable app data folder. */
  failFs?: boolean;
  /** Path the mocked save dialog returns; null means the user cancelled. */
  savePath?: string | null;
  /**
   * Whether the shell verifies the sidecar's listener. Default true: on
   * start_tts_server the mock emits `sidecar-ready` ({ port: 8765 }) and
   * is_tts_server_verified answers true. With false neither happens; a test
   * can verify later by emitting `sidecar-ready` itself.
   */
  sidecarVerified?: boolean;
  /** Token get_tts_access_token returns. Default: none (no X-API-Key is sent). */
  accessToken?: string;
}

/** Read a file from the mocked file system as text, or null if it is missing. */
export async function readMockFile(page: Page, path: string): Promise<string | null> {
  return page.evaluate((p) => {
    const bytes = (window as any).__mockFs?.get(p);
    return bytes ? new TextDecoder().decode(Uint8Array.from(bytes)) : null;
  }, path);
}

/** Paths currently in the mocked file system. */
export async function mockFilePaths(page: Page): Promise<string[]> {
  return page.evaluate(() => [...((window as any).__mockFs?.keys() ?? [])].sort());
}

/** Library files for `items`: index.json plus a WAV (and reference WAV) per item. */
export function libraryFiles(
  items: Array<{ id: string; metadata?: Record<string, unknown> }>,
  { withReferenceAudio = true }: { withReferenceAudio?: boolean } = {}
): Record<string, string | number[]> {
  const wav = Array.from(makeWavBytes());
  const files: Record<string, string | number[]> = {
    'library/index.json': JSON.stringify(items),
  };
  for (const item of items) {
    files[`library/${item.id}.wav`] = wav;
    if (withReferenceAudio && item.metadata?.hasReferenceAudio) {
      files[`library/${item.id}.ref.wav`] = wav;
    }
  }
  return files;
}

/** Commands the page has invoked, in order (see setupMocks). */
export async function invokedCommands(page: Page): Promise<string[]> {
  return page.evaluate(() => [...((window as any).__TAURI_INVOKE_LOG__ ?? [])]);
}

/** Deliver a Tauri event to the page's listeners, as the Rust side would. */
export async function emitTauriEvent(page: Page, event: string, payload: unknown) {
  await page.evaluate(
    ([name, data]) => (window as any).__emitTauriEvent(name, data),
    [event, payload] as const
  );
}

export async function setupMocks(
  page: Page,
  mockState: MockServerState = defaultMockState,
  options: MockOptions = {}
) {
  // Mock Tauri internals — include new env_manager commands. Event listeners
  // registered through @tauri-apps/api/event are kept, so tests can emit
  // events (window.__emitTauriEvent) the way the shell does.
  await page.addInitScript((init) => {
    // In-memory file system for @tauri-apps/plugin-fs (paths are used as keys;
    // the base directory is ignored).
    const encoder = new TextEncoder();
    const fsFiles = new Map<string, number[]>();
    const fsDirs = new Set<string>();
    for (const [path, content] of Object.entries(init.files ?? {})) {
      fsFiles.set(path, typeof content === 'string' ? Array.from(encoder.encode(content)) : content);
    }
    (window as any).__mockFs = fsFiles;
    (window as any).__dialogLog = [];
    const fsCommand = (op: string, args: any, options: any) => {
      if (init.failFs) throw new Error('Mock: file system unavailable');
      const headerPath = options?.headers?.path ? decodeURIComponent(options.headers.path) : '';
      switch (op) {
        case 'exists':
          return (
            fsFiles.has(args.path) ||
            fsDirs.has(args.path) ||
            [...fsFiles.keys()].some((key) => key.startsWith(`${args.path}/`))
          );
        case 'mkdir':
          fsDirs.add(args.path);
          return undefined;
        case 'read_file':
        case 'read_text_file': {
          const data = fsFiles.get(args.path);
          if (!data) throw new Error(`No such file or directory: ${args.path}`);
          return data.slice();
        }
        case 'write_file':
        case 'write_text_file':
          fsFiles.set(headerPath, Array.from(args as Uint8Array));
          return undefined;
        case 'remove':
          if (!fsFiles.delete(args.path)) throw new Error(`No such file or directory: ${args.path}`);
          return undefined;
        case 'rename': {
          const data = fsFiles.get(args.oldPath);
          if (!data) throw new Error(`No such file or directory: ${args.oldPath}`);
          fsFiles.set(args.newPath, data);
          fsFiles.delete(args.oldPath);
          return undefined;
        }
        default:
          throw new Error(`Mock fs: unsupported command ${op}`);
      }
    };

    const callbacks = new Map<number, (message: unknown) => void>();
    const listeners: Record<string, number[]> = {};
    let nextCallbackId = 1;
    (window as any).__TAURI_INVOKE_LOG__ = [];
    (window as any).__emitTauriEvent = (event: string, payload: unknown) => {
      // Like the shell: once sidecar-ready is emitted, the command agrees.
      if (event === 'sidecar-ready') (window as any).__sidecarVerified = true;
      for (const id of listeners[event] ?? []) {
        callbacks.get(id)?.({ event, id, payload });
      }
    };
    (window as any).__sidecarVerified = false;
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    (window as any).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: any, options?: any) => {
        (window as any).__TAURI_INVOKE_LOG__.push(cmd);
        if (cmd.startsWith('plugin:fs|')) {
          return fsCommand(cmd.slice('plugin:fs|'.length), args, options);
        }
        if (cmd === 'plugin:dialog|save') {
          (window as any).__dialogLog.push(args?.options ?? null);
          return init.savePath === undefined ? '/mock/Exports/export.wav' : init.savePath;
        }
        if (cmd === 'plugin:path|resolve_directory') {
          // 6 = BaseDirectory.Document, 21 = BaseDirectory.Home
          return args?.directory === 6 ? '/mock/Documents' : args?.directory === 21 ? '/mock/home' : '/mock/dir';
        }
        if (cmd === 'plugin:path|join') {
          return (args?.paths ?? []).join('/');
        }
        if (cmd === 'plugin:event|listen') {
          (listeners[args.event] ??= []).push(args.handler);
          return args.handler;
        }
        if (cmd === 'plugin:event|unlisten') return;
        if (cmd === 'get_tts_port') return 8765;
        if (cmd === 'start_tts_server') {
          (window as any).__sidecarVerified = false;
          if (init.sidecarVerified) {
            // The shell verifies the listener shortly after spawning it.
            setTimeout(() => (window as any).__emitTauriEvent('sidecar-ready', { port: 8765 }), 50);
          }
          return 'Server started';
        }
        if (cmd === 'get_tts_access_token') return init.accessToken ?? null;
        if (cmd === 'is_tts_server_verified') return (window as any).__sidecarVerified === true;
        if (cmd === 'get_sidecar_logs') {
          return [
            { level: 'INFO', message: '[10:00:00] INFO - Uvicorn running on http://127.0.0.1:8765', timestamp: '10:00:00' },
            { level: 'INFO', message: '[10:00:01] INFO - Generating custom voice: lang=english, fmt=wav, text=private words...', timestamp: '10:00:01' },
          ];
        }
        // Mock env_manager commands
        if (cmd === 'get_environment_status') {
          return {
            setup_complete: true,
            gpu_target: 'mps',
            gpu_display: 'Apple Silicon (MPS)',
            python_path: '/mock/venv/bin/python',
            venv_path: '/mock/venv',
            disk_usage_mb: 2500,
            uv_version: '0.6.6',
            uv_needs_update: false,
            state: 'ready',
            state_detail: null,
          };
        }
        if (cmd === 'repair_environment') {
          return 'Environment marked for repair. Restart the app to re-run setup.';
        }
        if (cmd === 'detect_gpu') {
          return JSON.stringify({ target: 'mps', display: 'Apple Silicon (MPS)' });
        }
        return Promise.resolve();
      },
      transformCallback: (callback: (message: unknown) => void) => {
        const id = nextCallbackId++;
        callbacks.set(id, callback);
        return id;
      },
    };
  }, {
    files: options.files ?? {},
    failFs: options.failFs ?? false,
    savePath: options.savePath,
    sidecarVerified: options.sidecarVerified ?? true,
    accessToken: options.accessToken,
  });

  const downloadPayloads = options.downloadProgress ?? [
    { status: 'idle', file_name: '', bytes_downloaded: 0, bytes_total: 0, speed_mbps: 0, eta: 0 },
  ];
  let downloadPayloadIndex = 0;

  // Mock all API endpoints
  await page.route('**/127.0.0.1:8765/**', async (route: Route) => {
    const url = route.request().url();
    const method = route.request().method();

    // --- Health & Status ---
    if (url.includes('/health')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'ok', version: '1.0.0' }),
      });
    }

    if (url.includes('/startup-status')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ phase: 'ready', message: 'Ready', progress: 100 }),
      });
    }

    if (url.includes('/model-status')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          loaded: mockState.modelLoaded,
          model_id: mockState.modelId,
          device: mockState.device,
          memory: { device: mockState.device, total_gb: 16, available_gb: 8 },
        }),
      });
    }

    if (url.includes('/system-info')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          python_version: '3.11.0',
          torch_version: '2.5.0',
          device: mockState.device,
          device_name: 'Apple Silicon (MPS)',
          memory_total_gb: 16,
          memory_available_gb: 8,
          cache_dir: '~/.cache/huggingface',
        }),
      });
    }

    // --- Speakers ---
    if (url.includes('/speakers-info')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { name: 'aiden', description: 'Warm and friendly', native_language: 'English', personality: 'Conversational', gender: 'Male' },
          { name: 'serena', description: 'Clear and professional', native_language: 'English', personality: 'Professional', gender: 'Female' },
        ]),
      });
    }

    if (url.includes('/speakers')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          speakers: ['aiden', 'dylan', 'eric', 'ono_anna', 'ryan', 'serena', 'sohee', 'uncle_fu', 'vivian'],
        }),
      });
    }

    if (url.includes('/languages')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          languages: ['english', 'chinese', 'japanese', 'korean'],
        }),
      });
    }

    // --- Model Management ---
    if (url.includes('/load-model') && method === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      if (options.loadModelDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.loadModelDelayMs));
      }
      mockState.modelId = body.model_id || '0.6b';
      mockState.modelLoaded = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'loaded', model_id: mockState.modelId }),
      });
    }

    if (url.includes('/unload-model') && method === 'POST') {
      mockState.modelLoaded = false;
      mockState.modelId = null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'unloaded' }),
      });
    }

    // --- Generation Endpoints (return mock WAV) ---
    if (url.includes('/generate/custom-voice') && method === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'audio/wav',
        body: Buffer.from(makeWavBytes()),
      });
    }

    if (url.includes('/generate/voice-clone') && method === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'audio/wav',
        body: Buffer.from(makeWavBytes()),
      });
    }

    if (url.includes('/generate/voice-design') && method === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'audio/wav',
        body: Buffer.from(makeWavBytes()),
      });
    }

    // --- Download Progress ---
    if (url.includes('/download-progress')) {
      const payload = downloadPayloads[Math.min(downloadPayloadIndex, downloadPayloads.length - 1)];
      downloadPayloadIndex += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      });
    }

    // --- Whisper ---
    if (url.includes('/whisper-status')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          loaded: mockState.whisperLoaded,
          model_size: mockState.whisperLoaded ? 'base' : null,
          device: 'cpu',
        }),
      });
    }

    if (url.includes('/whisper-models')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { size: 'base', parameters: '74M', download_size_mb: 145 },
          { size: 'small', parameters: '244M', download_size_mb: 461 },
        ]),
      });
    }

    if (url.includes('/load-whisper') && method === 'POST') {
      mockState.whisperLoaded = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'loaded', model_size: 'base' }),
      });
    }

    if (url.includes('/unload-whisper') && method === 'POST') {
      mockState.whisperLoaded = false;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'unloaded' }),
      });
    }

    // --- Local Translation ---
    if (url.includes('/translation-status')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          loaded: mockState.translationLoaded,
          model_key: mockState.translationLoaded ? (mockState.translationModelKey ?? 'nllb-600m') : null,
          model_id: mockState.translationLoaded ? 'facebook/nllb-200-distilled-600M' : null,
          device: 'cpu',
        }),
      });
    }

    if (url.includes('/translation-models')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            key: 'nllb-600m',
            label: 'NLLB Distilled 600M',
            model_id: 'facebook/nllb-200-distilled-600M',
            parameters: '600M',
            download_size_mb: 1300,
          },
        ]),
      });
    }

    if (url.includes('/load-translation') && method === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      mockState.translationLoaded = true;
      mockState.translationModelKey = body.model_key || 'nllb-600m';
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'loaded', model_key: mockState.translationModelKey }),
      });
    }

    if (url.includes('/unload-translation') && method === 'POST') {
      mockState.translationLoaded = false;
      mockState.translationModelKey = null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'unloaded' }),
      });
    }

    if (url.includes('/translate-text') && method === 'POST') {
      if (!mockState.translationLoaded) {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Translation model not loaded' }),
        });
      }

      const body = JSON.parse(route.request().postData() || '{}');
      const target = (body.target_language || 'english').toString().toLowerCase();
      const translated = target === 'spanish'
        ? 'hola mundo'
        : `${body.text ?? ''}`.toString();

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          text: translated,
          source_language: 'english',
          target_language: target,
        }),
      });
    }

    // --- Logs ---
    if (url.includes('/logs')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
    }

    // Default
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
}
