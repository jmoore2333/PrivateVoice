import { test, expect, Page } from '@playwright/test';
import { setupMocks, defaultMockState } from './helpers';

/**
 * Issue #13 regressions.
 *
 * The reporter ran a Voice Clone batch and could neither see nor change the
 * voice settings it would use, then read benign sidecar warnings as failures.
 */

/** Bypass onboarding with batch mode already enabled. */
async function setupWithBatchEnabled(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'privatevoice-settings',
      JSON.stringify({
        theme: 'dark',
        defaultModel: '0.6b',
        defaultSpeaker: 'aiden',
        autoLoadModel: true,
        showWaveform: true,
        showDebugOnStartup: false,
        exportFolder: '~/Documents/PrivateVoice',
        exportFormat: 'wav',
        wavSampleRate: null,
        wavBitDepth: 16,
        recentCacheSize: 10,
        enableWhisper: false,
        enableTranslation: false,
        enableBatchMode: true,
        hasCompletedOnboarding: true,
      })
    );
  });
}

async function openApp(page: Page) {
  await page.goto('/');
  await expect(page.locator('nav')).toBeVisible({ timeout: 20000 });
}

async function toggleBatchMode(page: Page) {
  await page.getByRole('switch', { name: 'Toggle batch mode' }).click();
}

test.describe('Batch mode keeps voice settings reachable (issue #13)', () => {
  test('Voice Clone reference audio stays visible with batch mode on', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState, modelId: '0.6b-base' });
    await setupWithBatchEnabled(page);
    await openApp(page);

    await page.locator('nav').getByRole('button', { name: 'Voice Clone' }).click();
    await expect(page.getByText(/reference audio/i).first()).toBeVisible();

    await toggleBatchMode(page);

    // The whole point of the fix: the panel is no longer swapped out, so the
    // reference audio a Voice Clone batch requires is still reachable.
    await expect(page.getByText(/reference audio/i).first()).toBeVisible();
    await expect(page.getByText('Batch Processing')).toBeVisible();
  });

  test('Custom Voice speaker picker stays visible with batch mode on', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);

    await toggleBatchMode(page);

    await expect(page.getByRole('button', { name: 'Preset' })).toBeVisible();
    // Target the picker card specifically: the summary card also names the
    // selected speaker, so a bare getByText('Aiden') matches two elements.
    await expect(page.getByRole('button', { name: /Aiden/ })).toBeVisible();
  });

  test('the effective-configuration card names the model and format', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);

    await toggleBatchMode(page);

    const summary = page.getByText('This batch will use').locator('..');
    await expect(summary).toBeVisible();
    await expect(summary).toContainText('0.6B Custom');
    await expect(summary).toContainText('WAV');
    await expect(summary).toContainText('Random');
  });

  test('the per-generation Generate button is hidden in batch mode', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);

    await expect(page.getByRole('button', { name: 'Generate', exact: true })).toBeVisible();
    await toggleBatchMode(page);

    await expect(page.getByRole('button', { name: 'Generate', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Process All' })).toBeVisible();
  });
});

test.describe('Batch file pre-flight (issue #13)', () => {
  test('a file over the character limit is rejected by name', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);
    await toggleBatchMode(page);

    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles({
      name: 'chapter-one.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('a'.repeat(2001)),
    });

    await expect(page.getByText(/chapter-one\.txt/)).toBeVisible();
    await expect(page.getByText(/2,000 character/i)).toBeVisible();
    await expect(page.getByText('No files queued.')).toBeVisible();
  });

  test('a file within the limit is queued', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);
    await toggleBatchMode(page);

    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles({
      name: 'fine.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('This one is short enough.'),
    });

    await expect(page.getByText('No files queued.')).toHaveCount(0);
    await expect(page.getByText('fine.txt')).toBeVisible();
    // The queue row carries an editable output name derived from the input;
    // the extension follows the export format and is shown, not typed.
    await expect(page.getByLabel('Output file name for fine.txt')).toHaveValue('fine');
    await expect(page.getByText('.wav', { exact: true })).toBeVisible();
  });

  test('non-Latin file names keep their own output names', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);
    await toggleBatchMode(page);

    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles([
      { name: '第一章.txt', mimeType: 'text/plain', buffer: Buffer.from('一') },
      { name: '第二章.txt', mimeType: 'text/plain', buffer: Buffer.from('二') },
    ]);

    await expect(page.getByLabel('Output file name for 第一章.txt')).toHaveValue('第一章');
    await expect(page.getByLabel('Output file name for 第二章.txt')).toHaveValue('第二章');
  });
});

test.describe('Help answers the reported questions (issue #13)', () => {
  test('capability section explains the absent sliders and cloned voices', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);

    await page.getByRole('button', { name: /help/i }).first().click();
    await page.getByRole('button', { name: /What You Can Control/i }).click();

    await expect(page.getByText(/no numeric parameters for rate, pitch, emphasis/i)).toBeVisible();
    await expect(page.getByText(/Cloned voices cannot use Custom Voice controls/i)).toBeVisible();
  });

  test('batch section explains which settings a batch uses', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);

    await page.getByRole('button', { name: /help/i }).first().click();
    await page.getByRole('button', { name: 'Batch Mode' }).click();

    await expect(
      page.getByText(/applies your current voice configuration to every queued file/i)
    ).toBeVisible();
    await expect(page.getByText(/informational, not failures/i)).toBeVisible();
  });
});

test.describe('Batch drag and drop (native drop handling is off in the shell)', () => {
  /** Dispatch an HTML5 drag-and-drop of `files` onto `selector`, as WebKit does. */
  async function dropFiles(page: Page, selector: string, files: Array<{ name: string; type: string; text: string }>) {
    return page.evaluate(
      ([sel, list]) => {
        const target = document.querySelector(sel)!;
        const data = new DataTransfer();
        for (const f of list) data.items.add(new File([f.text], f.name, { type: f.type }));
        target.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
        const drop = new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
        target.dispatchEvent(drop);
        return drop.defaultPrevented;
      },
      [selector, files] as const
    );
  }

  test('files dropped on the zone are queued; other file types are named and refused', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);
    await toggleBatchMode(page);

    const handled = await dropFiles(page, '[aria-label="Drop text files or browse"]', [
      { name: '第一章.txt', type: 'text/plain', text: 'One.' },
      { name: 'notes.md', type: '', text: 'Two.' },
      { name: 'photo.png', type: 'image/png', text: 'x' },
    ]);
    expect(handled).toBe(true);

    await expect(page.getByText('第一章.txt')).toBeVisible();
    await expect(page.getByText('notes.md')).toBeVisible();
    await expect(page.getByText(/photo\.png/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Process All' })).toBeEnabled();
  });

  test('a file dropped outside the zone is refused, so it cannot replace the app', async ({ page }) => {
    await setupMocks(page);
    await setupWithBatchEnabled(page);
    await openApp(page);

    const handled = await dropFiles(page, 'nav', [{ name: 'a.txt', type: 'text/plain', text: 'x' }]);
    // preventDefault stops the webview from navigating to the file.
    expect(handled).toBe(true);
    await expect(page.locator('nav')).toBeVisible();
  });
});
