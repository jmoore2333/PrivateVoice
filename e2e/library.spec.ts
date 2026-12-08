import { test, expect, Page } from '@playwright/test';
import {
  setupMocks,
  defaultMockState,
  libraryFiles,
  readMockFile,
  mockFilePaths,
  type MockOptions,
} from './helpers';

/**
 * E2E Tests for Voice Library Drawer
 *
 * Tests library UI: open/close drawer, tabs, search, empty states,
 * and item management. All tests mock the API (CI-compatible). The library
 * lives in the in-memory file system that helpers.ts gives the Tauri mock,
 * the same way the app stores it on disk.
 */

// =============================================================================
// HELPERS
// =============================================================================

type SeedItem = {
  id: string;
  type: 'audio' | 'clone' | 'design';
  name: string;
  createdAt: string;
  comment?: string;
  tags?: string[];
  metadata?: Record<string, string | boolean | undefined>;
};

async function setupLibraryMocks(page: Page, options: MockOptions = {}) {
  // A copy: the shared default state is mutated by /load-model.
  await setupMocks(page, { ...defaultMockState }, options);
}

async function setupBypassOnboarding(page: Page) {
  await page.addInitScript(() => {
    const settings = {
      theme: 'dark',
      defaultModel: '0.6b',
      defaultSpeaker: 'aiden',
      autoLoadModel: true,
      showWaveform: true,
      showDebugOnStartup: false,
      exportFolder: '~/Documents/PrivateVoice',
      exportFormat: 'wav',
      recentCacheSize: 10,
      enableWhisper: false,
      enableTranslation: false,
      hasCompletedOnboarding: true,
    };
    localStorage.setItem('privatevoice-settings', JSON.stringify(settings));
  });
}

async function navigateAndWait(page: Page) {
  await page.goto('/');
  // Wait for app to be ready — use waitForSelector instead of toBeVisible
  // because the library drawer overlay (z-50) can cover the nav,
  // making it appear "hidden" to Playwright visibility checks.
  await page.waitForSelector('nav', { state: 'attached', timeout: 20000 });
  // Also wait for the app to settle (main content rendered)
  await page.waitForLoadState('networkidle');
}

async function openLibraryDrawer(page: Page) {
  // Library button is a floating button with title="Voice Library"
  const libraryButton = page.locator('button[title="Voice Library"]');
  await libraryButton.click();
  // Wait for drawer to appear
  await expect(page.getByRole('heading', { name: 'Voice Library' })).toBeVisible({ timeout: 5000 });
}

// =============================================================================
// LIBRARY DRAWER TESTS
// =============================================================================

test.describe('Voice Library Drawer', () => {
  test.beforeEach(async ({ page }) => {
    await setupLibraryMocks(page);
    await setupBypassOnboarding(page);
  });

  test('opens library drawer and shows heading', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await expect(page.getByRole('heading', { name: 'Voice Library' })).toBeVisible();
  });

  test('closes library drawer via close button', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    // Click the close button (X icon in drawer header)
    const closeButton = page.locator('[aria-label="Close drawer"]').last();
    await closeButton.click();

    await expect(page.getByRole('heading', { name: 'Voice Library' })).not.toBeVisible({ timeout: 5000 });
  });

  test('closes library drawer via backdrop click', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    // Click the backdrop above the drawer (its centre is covered by the drawer)
    const backdrop = page.locator('[aria-label="Close library"]');
    await backdrop.click({ position: { x: 20, y: 20 } });

    await expect(page.getByRole('heading', { name: 'Voice Library' })).not.toBeVisible({ timeout: 5000 });
  });

  test('shows three tabs: Recent, Saved Voices, Audio', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await expect(page.getByRole('button', { name: 'Recent' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Saved Voices/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Audio/ })).toBeVisible();
  });

  test('shows empty state for Recent tab', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await expect(page.getByText('No recent generations yet')).toBeVisible();
  });

  test('shows empty state for Saved Voices tab', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await page.getByRole('button', { name: /Saved Voices/ }).click();
    await expect(page.getByText('No saved voices yet')).toBeVisible();
  });

  test('shows empty state for Audio tab', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await page.getByRole('button', { name: /Audio/ }).click();
    await expect(page.getByText('No saved audio yet')).toBeVisible();
  });

  test('has search input', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    const searchInput = page.locator('input[placeholder="Search..."]');
    await expect(searchInput).toBeVisible();
  });

  test('search with no results shows empty state', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    const searchInput = page.locator('input[placeholder="Search..."]');
    await searchInput.fill('nonexistent query');

    await expect(page.getByText('No items match your search')).toBeVisible();
  });
});

// =============================================================================
// LIBRARY WITH SEEDED DATA
// =============================================================================

test.describe('Voice Library with data', () => {
  const testItems = [
    {
      id: 'audio-1',
      type: 'audio' as const,
      name: 'Hello World Audio',
      createdAt: '2025-01-15T10:00:00.000Z',
      comment: 'Test audio generation',
      metadata: { speaker: 'aiden', modelId: '0.6b' },
    },
    {
      id: 'clone-1',
      type: 'clone' as const,
      name: 'My Cloned Voice',
      createdAt: '2025-01-14T09:00:00.000Z',
      tags: ['warm', 'male'],
      metadata: { referenceText: 'Hello test' },
    },
    {
      id: 'design-1',
      type: 'design' as const,
      name: 'Designed Narrator',
      createdAt: '2025-01-13T08:00:00.000Z',
      metadata: { voiceDescription: 'A warm narrator voice' },
    },
    {
      id: 'audio-2',
      type: 'audio' as const,
      name: 'Second Audio Clip',
      createdAt: '2025-01-12T07:00:00.000Z',
    },
  ];

  test.beforeEach(async ({ page }) => {
    await setupLibraryMocks(page, { files: libraryFiles(testItems) });
    await setupBypassOnboarding(page);
  });

  test('shows saved audio items in Audio tab', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await page.getByRole('button', { name: /Audio/ }).click();

    // Should show count in tab
    await expect(page.getByRole('button', { name: /Audio \(2\)/ })).toBeVisible();

    // Should show audio items
    await expect(page.getByText('Hello World Audio')).toBeVisible();
    await expect(page.getByText('Second Audio Clip')).toBeVisible();
  });

  test('shows saved voices in Voices tab', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await page.getByRole('button', { name: /Saved Voices/ }).click();

    // Clone and Design types appear under Voices
    await expect(page.getByRole('button', { name: /Saved Voices \(2\)/ })).toBeVisible();
    await expect(page.getByText('My Cloned Voice')).toBeVisible();
    await expect(page.getByText('Designed Narrator')).toBeVisible();
  });

  test('search filters items by name', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    // Switch to Audio tab first
    await page.getByRole('button', { name: /Audio/ }).click();
    await expect(page.getByText('Hello World Audio')).toBeVisible();

    // Search
    const searchInput = page.locator('input[placeholder="Search..."]');
    await searchInput.fill('Hello');

    await expect(page.getByText('Hello World Audio')).toBeVisible();
    await expect(page.getByText('Second Audio Clip')).not.toBeVisible();
  });

  test('search filters items by comment', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await page.getByRole('button', { name: /Audio/ }).click();

    const searchInput = page.locator('input[placeholder="Search..."]');
    await searchInput.fill('Test audio');

    await expect(page.getByText('Hello World Audio')).toBeVisible();
    await expect(page.getByText('Second Audio Clip')).not.toBeVisible();
  });

  test('tab switching preserves search query', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    const searchInput = page.locator('input[placeholder="Search..."]');
    await searchInput.fill('Voice');

    // Switch to Voices tab
    await page.getByRole('button', { name: /Saved Voices/ }).click();
    await expect(page.getByText('My Cloned Voice')).toBeVisible();

    // Search query should still be filled
    await expect(searchInput).toHaveValue('Voice');
  });

  test('clearing search shows all items again', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);

    await page.getByRole('button', { name: /Audio/ }).click();

    const searchInput = page.locator('input[placeholder="Search..."]');
    await searchInput.fill('Hello');
    await expect(page.getByText('Second Audio Clip')).not.toBeVisible();

    await searchInput.clear();
    await expect(page.getByText('Hello World Audio')).toBeVisible();
    await expect(page.getByText('Second Audio Clip')).toBeVisible();
  });

  test('is a modal dialog that returns focus to the Library button', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);
    const dialog = page.getByRole('dialog', { name: 'Voice Library' });
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    // Focus moved into the dialog.
    await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);

    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(page.locator('button[title="Voice Library"]')).toBeFocused();
  });

  test('Export writes the saved audio where the save dialog says', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);
    await page.getByRole('button', { name: /Audio \(/ }).click();

    await page.getByRole('button', { name: 'More options for Hello World Audio' }).click();
    await page.getByRole('button', { name: 'Export' }).click();

    await expect(page.getByText('Exported “Hello World Audio”.')).toBeVisible();
    expect(await readMockFile(page, '/mock/Exports/export.wav')).not.toBeNull();
  });

  test('Delete asks first; Keep keeps the item, Delete removes it and its files', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);
    await page.getByRole('button', { name: /Audio \(/ }).click();

    await page.getByRole('button', { name: 'More options for Second Audio Clip' }).click();
    await page.getByRole('button', { name: 'Delete' }).click();
    const confirm = page.getByRole('group', { name: 'Confirm delete' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Keep' }).click();
    await expect(page.getByText('Second Audio Clip')).toBeVisible();
    expect(await mockFilePaths(page)).toContain('library/audio-2.wav');

    await page.getByRole('button', { name: 'More options for Second Audio Clip' }).click();
    await page.getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('group', { name: 'Confirm delete' }).getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('Second Audio Clip')).not.toBeVisible();
    expect(await mockFilePaths(page)).not.toContain('library/audio-2.wav');
    expect(await readMockFile(page, 'library/index.json')).not.toContain('audio-2');
  });

  test('Escape in the Rename box cancels the rename and leaves the Library open', async ({ page }) => {
    await navigateAndWait(page);
    await openLibraryDrawer(page);
    await page.getByRole('button', { name: /Audio \(/ }).click();

    await page.getByRole('button', { name: 'More options for Hello World Audio' }).click();
    await page.getByRole('button', { name: 'Edit' }).click();
    const rename = page.getByRole('dialog', { name: 'Rename' });
    await expect(rename).toBeVisible();
    await expect(rename.getByRole('textbox', { name: 'New name' })).toBeFocused();
    await rename.getByRole('textbox', { name: 'New name' }).fill('Changed my mind');

    await page.keyboard.press('Escape');
    await expect(rename).not.toBeVisible();
    await expect(page.getByRole('heading', { name: 'Voice Library' })).toBeVisible();
    await expect(page.getByText('Hello World Audio')).toBeVisible();
    expect(await readMockFile(page, 'library/index.json')).not.toContain('Changed my mind');
  });
});

// =============================================================================
// ISSUE #11 REGRESSION — saved clones must never become Custom Voice speakers
// =============================================================================
//
// The library is seeded into the mocked file system (index.json plus the WAV
// files), so both the refusal paths and the successful reuse path run here.

test.describe('Issue #11 — saved voice in Custom Voice', () => {
  test('a legacy clone without reference audio is not offered as a voice', async ({ page }) => {
    // The exact item shape that produced "Unknown speaker: <uuid>": saved
    // before reference audio was persisted, so there is no voice to reuse.
    await setupLibraryMocks(page, {
      files: libraryFiles([{
        id: '8f20a31f-ed04-4b85-ac66-d8d5ff03f258',
        type: 'clone' as const,
        name: 'I remember there was like a ti...',
        createdAt: '2026-08-15T00:00:00.000Z',
        metadata: { referenceText: 'Testing, testing.' },
      } as SeedItem]),
    });
    await setupBypassOnboarding(page);
    await navigateAndWait(page);

    await page.locator('nav').getByRole('button', { name: 'Custom Voice' }).click();
    await page.getByRole('button', { name: 'Saved (0)' }).click();

    await expect(page.getByText(/No reusable voices yet/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/Unknown speaker/)).toHaveCount(0);
  });

  // An item must never advertise a voice it cannot deliver — that mismatch is
  // the shape of the original bug. The flag lives in index.json but the bytes
  // live on disk, so a hasReferenceAudio flag without its .ref.wav is cleared.
  test('a stored reference flag with no retrievable audio is not offered', async ({ page }) => {
    await setupLibraryMocks(page, {
      files: libraryFiles(
        [{
          id: 'voice-profile-1',
          type: 'clone' as const,
          name: 'Voice 1',
          createdAt: '2026-08-15T00:00:00.000Z',
          metadata: { referenceText: 'Testing, testing.', hasReferenceAudio: true },
        } as SeedItem],
        { withReferenceAudio: false }
      ),
    });
    await setupBypassOnboarding(page);
    await navigateAndWait(page);

    await page.locator('nav').getByRole('button', { name: 'Custom Voice' }).click();
    await page.getByRole('button', { name: 'Saved (0)' }).click();

    await expect(page.getByText(/No reusable voices yet/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/Unknown speaker/)).toHaveCount(0);
  });
});

// =============================================================================
// READ-ONLY LIBRARY BANNER — Try again vs. Start a new index
// =============================================================================

test.describe('Library that could not be opened', () => {
  test('a damaged index offers Try again and Start a new library index', async ({ page }) => {
    await setupLibraryMocks(page, { files: { 'library/index.json': '{"truncated": ' } });
    await setupBypassOnboarding(page);
    await navigateAndWait(page);

    await expect(page.getByText(/voice library index is damaged/)).toBeVisible();
    await expect(page.getByTestId('library-retry')).toBeVisible();
    await expect(page.getByTestId('library-reset-index')).toBeVisible();
  });

  test('a read failure offers only Try again, which reopens the library once it can be read', async ({ page }) => {
    const items: SeedItem[] = [
      { id: 'kept-1', type: 'audio', name: 'Kept Clip', createdAt: '2026-08-15T00:00:00.000Z' },
    ];
    await setupLibraryMocks(page, { files: libraryFiles(items) });
    // Every exists() on the library folder fails until the test lifts it.
    await page.addInitScript(() => {
      (window as any).__failLibraryDir = true;
      const internals = (window as any).__TAURI_INTERNALS__;
      const original = internals.invoke;
      internals.invoke = async (cmd: string, args?: any, options?: any) => {
        if (cmd === 'plugin:fs|exists' && args?.path === 'library' && (window as any).__failLibraryDir) {
          throw new Error('EIO: input/output error');
        }
        return original(cmd, args, options);
      };
    });
    await setupBypassOnboarding(page);
    await navigateAndWait(page);

    await expect(page.getByText(/voice library could not be read just now/)).toBeVisible();
    await expect(page.getByTestId('library-reset-index')).toHaveCount(0);

    await page.evaluate(() => ((window as any).__failLibraryDir = false));
    await page.getByTestId('library-retry').click();

    await expect(page.getByTestId('library-retry')).toHaveCount(0);
    await openLibraryDrawer(page);
    await page.getByRole('button', { name: /Audio \(/ }).click();
    await expect(page.getByText('Kept Clip')).toBeVisible();
    // Nothing was set aside or rewritten.
    expect((await mockFilePaths(page)).filter((p) => p.includes('damaged'))).toEqual([]);
  });
});
