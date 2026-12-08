import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const dialog = { save: vi.fn() };
const fs = { writeFile: vi.fn() };
const path = {
  documentDir: vi.fn(async () => '/Users/me/Documents'),
  homeDir: vi.fn(async () => '/Users/me'),
  join: vi.fn(async (...parts: string[]) => parts.join('/')),
};

vi.mock('@tauri-apps/plugin-dialog', () => dialog);
vi.mock('@tauri-apps/plugin-fs', () => fs);
vi.mock('@tauri-apps/api/path', () => path);

import {
  saveBlobAs,
  localTimestamp,
  resolveExportDir,
  isDefaultExportFolder,
  LEGACY_DEFAULT_EXPORT_FOLDER,
} from './exportFile';

const WAV = { name: 'WAV Audio', extensions: ['wav'] };

function audioBlob() {
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' });
  return blob;
}

describe('localTimestamp', () => {
  it('uses local time for both the date and the time', () => {
    // 23:30 local on Jan 2: the old code took the date from toISOString(),
    // which is already Jan 3 anywhere west of UTC.
    expect(localTimestamp(new Date(2026, 0, 2, 23, 30, 5))).toBe('2026-01-02_233005');
  });
});

describe('export folder', () => {
  it('treats the old never-expanded default as "Documents"', async () => {
    expect(isDefaultExportFolder(LEGACY_DEFAULT_EXPORT_FOLDER)).toBe(true);
    expect(await resolveExportDir(LEGACY_DEFAULT_EXPORT_FOLDER)).toBe('/Users/me/Documents');
    expect(await resolveExportDir('')).toBe('/Users/me/Documents');
  });

  it('expands ~ because the save dialog does not', async () => {
    expect(await resolveExportDir('~/Music/Takes')).toBe('/Users/me/Music/Takes');
  });

  it('uses a folder picked in Settings as is', async () => {
    expect(await resolveExportDir('/Volumes/Work/Audio')).toBe('/Volumes/Work/Audio');
  });
});

describe('saveBlobAs inside the app', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('writes to the path the dialog returns, starting in Documents by default', async () => {
    dialog.save.mockResolvedValue('/Users/me/Desktop/take.wav');

    expect(await saveBlobAs(audioBlob(), 'take.wav', WAV, '')).toBe('saved');

    expect(dialog.save).toHaveBeenCalledWith({
      defaultPath: '/Users/me/Documents/take.wav',
      filters: [WAV],
    });
    expect(fs.writeFile).toHaveBeenCalledWith('/Users/me/Desktop/take.wav', expect.any(Uint8Array));
  });

  it('does nothing when the dialog is cancelled', async () => {
    dialog.save.mockResolvedValue(null);
    expect(await saveBlobAs(audioBlob(), 'take.wav', WAV)).toBe('cancelled');
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('rejects when the write fails, with no browser-download fallback', async () => {
    dialog.save.mockResolvedValue('/read-only/take.wav');
    fs.writeFile.mockRejectedValue(new Error('Read-only file system'));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');

    await expect(saveBlobAs(audioBlob(), 'take.wav', WAV)).rejects.toThrow('Read-only file system');
    expect(click).not.toHaveBeenCalled();
  });
});

describe('saveBlobAs in a plain browser', () => {
  it('downloads through a link and revokes the URL later, not immediately', async () => {
    vi.useFakeTimers();
    const revoke = vi.fn();
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:download');
    globalThis.URL.revokeObjectURL = revoke;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    expect(await saveBlobAs(audioBlob(), 'take.wav', WAV)).toBe('downloaded');
    expect(click).toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:download');
    vi.useRealTimers();
  });
});
