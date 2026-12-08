import { test, expect, Page } from '@playwright/test';
import { setupMocks, defaultMockState } from './helpers';

/**
 * Keyboard and dialog behaviour: global shortcuts must not take keys away
 * from focused controls or open dialogs, dialogs are real modal dialogs, and
 * the debug console neither duplicates lines nor shows what the user typed.
 */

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

async function openApp(page: Page) {
  await page.goto('/');
  await expect(page.locator('nav')).toBeVisible({ timeout: 20000 });
}

function recordGenerates(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/generate/')) urls.push(request.url());
  });
  return urls;
}

test.describe('Shortcuts leave focused controls alone', () => {
  test.beforeEach(async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page);
  });

  test('Space on a focused button presses it', async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: 'Help', exact: true }).focus();
    await page.keyboard.press(' ');
    await expect(page.getByRole('dialog', { name: 'Help' })).toBeVisible();
  });

  test('Settings is a modal dialog: Escape closes it and focus goes back', async ({ page }) => {
    await openApp(page);
    const opener = page.getByRole('button', { name: 'Settings', exact: true });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Tab stays inside the dialog.
    for (let i = 0; i < 5; i++) await page.keyboard.press('Tab');
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);

    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(opener).toBeFocused();
  });

  test('mode shortcuts do nothing while a dialog is open', async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await page.keyboard.press('Control+2');
    await page.keyboard.press('Escape');
    // Still in Custom Voice: its text box is there, the clone transcript is not.
    await expect(page.getByPlaceholder('Enter the text you want to generate as speech...')).toBeVisible();
    await expect(page.locator('#voice-clone-transcript')).toHaveCount(0);
  });

  test('help "?" buttons have accessible names', async ({ page }) => {
    await openApp(page);
    await expect(page.getByRole('button', { name: 'Help: style instruction' })).toBeVisible();
  });
});

test.describe('Cmd+Enter and batches', () => {
  test('Cmd+Enter generates in single mode but not in batch mode', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page, { enableBatchMode: true });
    const generates = recordGenerates(page);
    await openApp(page);

    await page.getByPlaceholder('Enter the text you want to generate as speech...').fill('Hello there');
    await page.keyboard.press('Control+Enter');
    await expect.poll(() => generates.length).toBe(1);
    await expect(page.getByRole('button', { name: 'Regenerate' })).toBeVisible({ timeout: 10000 });

    await page.getByRole('switch', { name: 'Toggle batch mode' }).click();
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(500);
    expect(generates).toHaveLength(1);
  });
});

test.describe('Debug console', () => {
  test('Refresh does not duplicate lines, and user text is hidden', async ({ page }) => {
    await setupMocks(page, { ...defaultMockState });
    await seedSettings(page);
    await openApp(page);

    await page.locator('button[title="Toggle Debug Console"]').click();
    const refresh = page.getByRole('button', { name: 'Refresh' });
    await refresh.click();
    await refresh.click();
    await expect(page.getByText('Uvicorn running', { exact: false })).toHaveCount(1);
    await expect(page.getByText(/text=\[hidden\]/)).toHaveCount(1);
    await expect(page.getByText(/private words/)).toHaveCount(0);
  });
});
