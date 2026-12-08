import { test, expect, Page } from '@playwright/test';
import {
  setupMocks,
  defaultMockState,
  emitTauriEvent,
  invokedCommands,
  type MockServerState,
} from './helpers';

/**
 * Engine lifecycle: who loads a model and when, model download progress, the
 * engine stopping after startup, and the model lock while work is running.
 */

const MB = 1024 * 1024;

async function seedSettings(page: Page, overrides: Record<string, unknown> = {}) {
  await page.addInitScript((values) => {
    localStorage.setItem(
      'privatevoice-settings',
      JSON.stringify({
        theme: 'dark',
        defaultModel: '0.6b',
        defaultSpeaker: 'aiden',
        autoLoadModel: true,
        exportFormat: 'wav',
        hasCompletedOnboarding: true,
        ...values,
      })
    );
  }, overrides);
}

function noModel(): MockServerState {
  return { ...defaultMockState, modelLoaded: false, modelId: null };
}

/** Collect the bodies of every POST /load-model the page sends. */
function recordModelLoads(page: Page): string[] {
  const bodies: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/load-model')) {
      bodies.push(request.postData() ?? '');
    }
  });
  return bodies;
}

async function openApp(page: Page) {
  await page.goto('/');
  await expect(page.locator('nav')).toBeVisible({ timeout: 20000 });
}

test.describe('Who loads a model', () => {
  test('first launch: nothing downloads behind the Welcome dialog', async ({ page }) => {
    await setupMocks(page, noModel());
    const loads = recordModelLoads(page);
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Welcome to PrivateVoice' })).toBeVisible({
      timeout: 20000,
    });
    // The engine answers within a poll or two; give it several.
    await page.waitForTimeout(2000);
    expect(loads).toHaveLength(0);

    await page.getByRole('button', { name: /1\.7B\s+~3\.4 GB/ }).click();
    await page.getByRole('button', { name: 'Get Started' }).click();

    await expect.poll(() => loads.length).toBe(1);
    expect(JSON.parse(loads[0]).model_id).toBe('1.7b');
    await page.waitForTimeout(1500);
    expect(loads).toHaveLength(1);
  });

  test('returning user: exactly one load, of the default model', async ({ page }) => {
    await setupMocks(page, noModel());
    await seedSettings(page, { defaultModel: '1.7b' });
    const loads = recordModelLoads(page);
    await openApp(page);

    await expect.poll(() => loads.length).toBe(1);
    expect(JSON.parse(loads[0]).model_id).toBe('1.7b');
    await page.waitForTimeout(1500);
    expect(loads).toHaveLength(1);
  });
});

test.describe('Model download progress', () => {
  test('shows bytes while a model downloads, then clears', async ({ page }) => {
    await setupMocks(page, noModel(), {
      loadModelDelayMs: 3000,
      downloadProgress: [
        {
          status: 'downloading',
          file_name: 'model.safetensors',
          bytes_downloaded: 1,
          bytes_total: 3,
          speed_mbps: 0,
          eta: 0,
          downloaded_bytes: 600 * MB,
          total_bytes: 1200 * MB,
        },
      ],
    });
    await seedSettings(page);
    await openApp(page);

    const banner = page.getByTestId('model-load-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Downloading 0.6B Custom');
    await expect(page.getByTestId('model-download-stats')).toContainText('600 MB of 1.17 GB');

    await expect(banner).toBeHidden({ timeout: 10000 });
  });
});

test.describe('Engine stopped after startup', () => {
  test('shows a banner with the exit code, and Restart starts the engine again', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page);
    const loads = recordModelLoads(page);
    await openApp(page);

    await emitTauriEvent(page, 'sidecar-exited', { code: 137, during_startup: false });

    const banner = page.getByTestId('engine-stopped-banner');
    await expect(banner).toContainText('The speech engine stopped unexpectedly (exit code 137).');
    // Nothing can be loaded into an engine that is not running.
    await expect(page.getByTestId('model-menu-button')).toBeDisabled();

    await banner.getByRole('button', { name: 'Restart engine' }).click();
    await expect(banner).toBeHidden({ timeout: 10000 });

    const starts = (await invokedCommands(page)).filter((cmd) => cmd === 'start_tts_server');
    expect(starts).toHaveLength(2);
    // A restart never reloads a model on its own: the load may be what crashed it.
    expect(loads).toHaveLength(0);
    await expect(page.getByTestId('model-menu-button')).toBeEnabled();
  });

  test('a crash during startup shows the startup error with Retry', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page);
    // Keep the engine "not ready" so the crash lands on the loading screen.
    await page.route('**/127.0.0.1:8765/health', (route) => route.fulfill({ status: 503, body: '' }));
    await page.goto('/');
    await expect.poll(async () => (await invokedCommands(page)).includes('start_tts_server')).toBe(true);

    await emitTauriEvent(page, 'sidecar-exited', { code: 1, during_startup: true });

    await expect(page.getByText('The speech engine stopped unexpectedly (exit code 1).')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('a safety stop after startup shows its reason and can be restarted', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page);
    await openApp(page);

    // The shell stopped the engine because another program held its port.
    const reason = 'Another program is answering on port 8765, not PrivateVoice\'s speech engine.';
    await emitTauriEvent(page, 'sidecar-exited', { code: null, during_startup: true, message: reason });

    const banner = page.getByTestId('engine-stopped-banner');
    await expect(banner).toContainText('The speech engine stopped unexpectedly.');
    await expect(banner).toContainText(reason);
    await banner.getByRole('button', { name: 'Restart engine' }).click();
    await expect(banner).toBeHidden({ timeout: 10000 });
  });

  test('a safety stop during startup shows its reason with Retry', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page);
    await page.route('**/127.0.0.1:8765/health', (route) => route.fulfill({ status: 503, body: '' }));
    await page.goto('/');
    await expect.poll(async () => (await invokedCommands(page)).includes('start_tts_server')).toBe(true);

    const reason = 'Another program is answering on port 8765, not PrivateVoice\'s speech engine.';
    await emitTauriEvent(page, 'sidecar-exited', { code: null, during_startup: true, message: reason });

    await expect(page.getByText(reason)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  });
});

test.describe('Sidecar verification (known-ready)', () => {
  test('a server answering on the port is not ready, and gets no token, until the shell verifies it', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState }, { sidecarVerified: false, accessToken: 'secret-token' });
    await seedSettings(page);
    const requests: Array<{ url: string; key: string | null }> = [];
    page.on('request', async (request) => {
      if (!request.url().includes('127.0.0.1:8765')) return;
      requests.push({ url: request.url(), key: (await request.allHeaders())['x-api-key'] ?? null });
    });
    await page.goto('/');
    await expect.poll(async () => (await invokedCommands(page)).includes('start_tts_server')).toBe(true);

    // /health would answer 200, but the shell has not verified the listener.
    await page.waitForTimeout(2000);
    await expect(page.locator('nav')).toBeHidden();
    expect(requests.filter((r) => r.key !== null)).toEqual([]);
    expect(requests.filter((r) => r.url.includes('/model-status'))).toEqual([]);
    // It keeps asking the shell rather than trusting the port.
    expect((await invokedCommands(page)).filter((c) => c === 'is_tts_server_verified').length).toBeGreaterThan(1);

    await emitTauriEvent(page, 'sidecar-ready', { port: 8765 });

    await expect(page.locator('nav')).toBeVisible({ timeout: 10000 });
    await expect.poll(() => requests.some((r) => r.key === 'secret-token')).toBe(true);
  });

  test('a verification that happened before the page listened is still seen', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState }, { sidecarVerified: false });
    await seedSettings(page);
    // The shell verified the listener before the page subscribed: no event
    // will arrive, but the command answers true.
    await page.addInitScript(() => {
      const internals = (window as any).__TAURI_INTERNALS__;
      const original = internals.invoke;
      internals.invoke = async (cmd: string, ...rest: unknown[]) => {
        if (cmd === 'is_tts_server_verified') {
          (window as any).__TAURI_INVOKE_LOG__.push(cmd);
          return true;
        }
        return original(cmd, ...rest);
      };
    });

    await openApp(page);
  });
});

test.describe('Model lock while work runs', () => {
  test('the model menu is disabled while a batch runs', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page, { enableBatchMode: true });
    await page.route('**/127.0.0.1:8765/batch-progress', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'running', completed: 0, total: 1, current_item: 'one.wav' }),
      })
    );
    await page.route('**/127.0.0.1:8765/generate/batch', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await route.fulfill({ status: 200, contentType: 'application/zip', body: Buffer.from('PK\x05\x06') });
    });
    await openApp(page);

    await page.getByRole('switch', { name: 'Toggle batch mode' }).click();
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles({
      name: 'one.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Short text.'),
    });
    await page.getByRole('button', { name: 'Process All' }).click();

    const modelButton = page.getByTestId('model-menu-button');
    await expect(modelButton).toBeDisabled();
    await expect(modelButton).toHaveAttribute('title', /batch is running/i);

    // Unlocked again once the batch has finished.
    await expect(modelButton).toBeEnabled({ timeout: 10000 });
  });
});
