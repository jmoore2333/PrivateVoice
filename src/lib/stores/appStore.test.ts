import { describe, it, expect, beforeEach } from 'vitest';
// The phase strings are checked against the real emitters, read as text.
import setupRs from '../../../src-tauri/src/env_manager/setup.rs?raw';
import libRs from '../../../src-tauri/src/lib.rs?raw';
import mainPy from '../../../python/tts_server/main.py?raw';
import { appStore, isKnownStartupPhase } from './appStore.svelte';

describe('appStore', () => {
  beforeEach(() => {
    // Reset to initial state
    appStore.resetStartup();
    appStore.resetDownload();
  });

  describe('startup phases', () => {
    it('starts in initializing phase', () => {
      expect(appStore.state.startup.phase).toBe('initializing');
      expect(appStore.state.startup.progress).toBe(0);
      expect(appStore.isStartupComplete()).toBe(false);
      expect(appStore.isStartupError()).toBe(false);
    });

    it('transitions through startup phases with correct progress ranges', () => {
      appStore.setStartupPhase('starting-server');
      expect(appStore.state.startup.phase).toBe('starting-server');
      expect(appStore.state.startup.progress).toBe(70);

      appStore.setStartupPhase('checking-models');
      expect(appStore.state.startup.phase).toBe('checking-models');
      expect(appStore.state.startup.progress).toBe(78);

      appStore.setStartupPhase('loading-model');
      expect(appStore.state.startup.phase).toBe('loading-model');
      expect(appStore.state.startup.progress).toBe(94);

      appStore.setStartupPhase('ready');
      expect(appStore.state.startup.phase).toBe('ready');
      expect(appStore.state.startup.progress).toBe(100);
      expect(appStore.isStartupComplete()).toBe(true);
    });

    it('uses default message for phase', () => {
      appStore.setStartupPhase('downloading');
      expect(appStore.state.startup.message).toBe('Downloading model from HuggingFace...');
    });

    it('accepts custom message for phase', () => {
      appStore.setStartupPhase('downloading', 'Downloading 0.6B model...');
      expect(appStore.state.startup.message).toBe('Downloading 0.6B model...');
    });

    it('sets error state', () => {
      appStore.setStartupError('Connection failed');
      expect(appStore.state.startup.phase).toBe('error');
      expect(appStore.state.startup.message).toBe('Connection failed');
      expect(appStore.state.startup.progress).toBe(0);
      expect(appStore.isStartupError()).toBe(true);
      expect(appStore.isStartupComplete()).toBe(false);
    });

    it('maps sub-progress within phase range', () => {
      appStore.setStartupPhase('downloading'); // range: 82-94
      appStore.setStartupProgress(50); // 50% of download phase
      // 82 + (50/100) * (94-82) = 82 + 6 = 88
      expect(appStore.state.startup.progress).toBe(88);
    });

    it("accepts the server's downloading-model phase", () => {
      // main.py sets this phase on every /load-model. It used to be missing
      // from the table, so setStartupPhase threw and killed the startup poll.
      expect(() => appStore.setStartupPhase('downloading-model')).not.toThrow();
      expect(appStore.state.startup.phase).toBe('downloading-model');
      expect(appStore.state.startup.progress).toBe(82);
      expect(() => appStore.setStartupProgress(50)).not.toThrow();
      expect(appStore.state.startup.progress).toBe(88);
    });

    it('does not throw on a phase it does not know', () => {
      const unknown = 'phase-from-a-newer-server' as Parameters<typeof appStore.setStartupPhase>[0];
      expect(() => appStore.setStartupPhase(unknown, 'Doing something new')).not.toThrow();
      expect(appStore.state.startup.message).toBe('Doing something new');
      expect(() => appStore.setStartupProgress(40)).not.toThrow();
    });

    it('clamps progress to phase maximum', () => {
      appStore.setStartupPhase('downloading'); // range: 82-94
      appStore.setStartupProgress(200); // over 100%
      expect(appStore.state.startup.progress).toBe(94);
    });
  });

  describe('download progress', () => {
    it('starts with idle download', () => {
      expect(appStore.state.download.status).toBe('idle');
      expect(appStore.state.download.bytesDownloaded).toBe(0);
    });

    it('updates download progress', () => {
      appStore.updateDownloadProgress({
        status: 'downloading',
        fileName: 'model.safetensors',
        bytesDownloaded: 500_000_000,
        bytesTotal: 1_000_000_000,
        speedMbps: 50,
        eta: 10,
      });
      expect(appStore.state.download.status).toBe('downloading');
      expect(appStore.state.download.fileName).toBe('model.safetensors');
      expect(appStore.state.download.bytesDownloaded).toBe(500_000_000);
    });

    it('updates startup progress when downloading', () => {
      appStore.setStartupPhase('downloading');
      appStore.updateDownloadProgress({
        status: 'downloading',
        bytesDownloaded: 500_000_000,
        bytesTotal: 1_000_000_000,
      });
      // 50% download maps to: 82 + (50/100) * (94-82) = 82 + 6 = 88
      expect(appStore.state.startup.progress).toBe(88);
    });

    it('resets download state', () => {
      appStore.updateDownloadProgress({ status: 'downloading', fileName: 'test.bin' });
      appStore.resetDownload();
      expect(appStore.state.download.status).toBe('idle');
      expect(appStore.state.download.fileName).toBe('');
    });
  });

  describe('UI toggles', () => {
    it('toggles debug console', () => {
      expect(appStore.state.showDebugConsole).toBe(false);
      appStore.toggleDebugConsole();
      expect(appStore.state.showDebugConsole).toBe(true);
      appStore.toggleDebugConsole();
      expect(appStore.state.showDebugConsole).toBe(false);
    });

    it('toggles settings', () => {
      expect(appStore.state.showSettings).toBe(false);
      appStore.toggleSettings();
      expect(appStore.state.showSettings).toBe(true);
    });

    it('toggles help', () => {
      expect(appStore.state.showHelp).toBe(false);
      appStore.toggleHelp();
      expect(appStore.state.showHelp).toBe(true);
    });

    it('toggles voice library', () => {
      expect(appStore.state.showVoiceLibrary).toBe(false);
      appStore.toggleVoiceLibrary();
      expect(appStore.state.showVoiceLibrary).toBe(true);
    });

    it('sets theme', () => {
      appStore.setTheme('dark');
      expect(appStore.state.theme).toBe('dark');
      appStore.setTheme('light');
      expect(appStore.state.theme).toBe('light');
    });
  });

  describe('startup progress never moves backwards (installer-5)', () => {
    it('knows every phase the shell and the server emit', () => {
      const sources = [setupRs, libRs, mainPy];
      const patterns = [
        /phase\(\s*report,\s*"([a-z-]+)"/g, // setup.rs phase(report, "...", ...)
        /Some\(\(\s*"([a-z-]+)"/g, // setup.rs run_streaming(.., Some(("phase", lo, hi)))
        /emit_startup\(\s*&?app,\s*"([a-z-]+)"/g, // lib.rs emit_startup(&app, "...", ...)
        /phase:\s*"([a-z-]+)"\.to_string\(\)/g, // lib.rs StartupEvent { phase: "..." }
        /set_phase\(\s*"([a-z-]+)"/g, // main.py state.set_phase("...", ...)
      ];
      const phases = new Set<string>();
      for (const text of sources) {
        for (const re of patterns) {
          for (const m of text.matchAll(re)) phases.add(m[1]);
        }
      }
      // Sanity: the scan found the setup phases, including the two that were missing.
      expect(phases).toContain('setup-cleaning');
      expect(phases).toContain('setup-finishing');
      expect(phases).toContain('setup-installing-deps');
      expect(phases).toContain('downloading-model');
      expect([...phases].filter((p) => !isKnownStartupPhase(p))).toEqual([]);
    });

    it('a full install sequence, as setup.rs and lib.rs emit it, only moves forward', () => {
      // [phase, progress] in emission order for a repair (setup.rs + lib.rs).
      const sequence: Array<[string, number]> = [
        ['initializing', 0],
        ['setup-detecting-hardware', 1],
        ['setup-cleaning', 1],
        ['setup-detecting-hardware', 2],
        ['setup-detecting-hardware', 3],
        ['setup-checking-disk', 4],
        ['setup-copying-source', 5],
        ['setup-installing-python', 7],
        ['setup-installing-python', 14],
        ['setup-creating-venv', 15],
        ['setup-installing-deps', 22],
        ['setup-installing-deps', 85],
        ['setup-verifying', 86],
        ['setup-finishing', 95],
        ['setup-complete', 97],
        ['starting-server', 100],
        ['starting-server', 5],
        ['starting-server', 10],
        ['checking-models', 20],
      ];
      let last = -1;
      for (const [phase, progress] of sequence) {
        appStore.setStartupPhase(phase as Parameters<typeof appStore.setStartupPhase>[0]);
        appStore.setStartupProgress(progress);
        const now = appStore.state.startup.progress;
        expect(now, `${phase} ${progress}`).toBeGreaterThanOrEqual(last);
        last = now;
      }
      expect(last).toBeGreaterThanOrEqual(78);
      expect(last).toBeLessThan(100);
    });

    it('setup-finishing then setup-complete does not drop from ~95% to ~70%', () => {
      appStore.setStartupPhase('setup-verifying');
      appStore.setStartupProgress(86);
      appStore.setStartupPhase('setup-finishing');
      appStore.setStartupProgress(95);
      const finishing = appStore.state.startup.progress;
      expect(finishing).toBeLessThanOrEqual(68);
      appStore.setStartupPhase('setup-complete');
      appStore.setStartupProgress(97);
      expect(appStore.state.startup.progress).toBeGreaterThanOrEqual(finishing);
    });

    it('an unknown phase keeps the bar where it is', () => {
      appStore.setStartupPhase('setup-installing-deps');
      appStore.setStartupProgress(50);
      const before = appStore.state.startup.progress;
      const unknown = 'setup-something-new' as Parameters<typeof appStore.setStartupPhase>[0];
      appStore.setStartupPhase(unknown, 'New step');
      expect(appStore.state.startup.progress).toBe(before);
      appStore.setStartupProgress(99);
      expect(appStore.state.startup.progress).toBe(before);
      appStore.setStartupProgress(1);
      expect(appStore.state.startup.progress).toBe(before);
    });

    it('an error resets to 0, and resetStartup starts over', () => {
      appStore.setStartupPhase('checking-models');
      appStore.setStartupError('boom');
      expect(appStore.state.startup.progress).toBe(0);
      appStore.setStartupPhase('initializing');
      expect(appStore.state.startup.progress).toBe(0);

      appStore.setStartupPhase('loading-model');
      appStore.resetStartup('Retrying...');
      expect(appStore.state.startup.phase).toBe('initializing');
      expect(appStore.state.startup.message).toBe('Retrying...');
      expect(appStore.state.startup.progress).toBe(0);
    });
  });
});
