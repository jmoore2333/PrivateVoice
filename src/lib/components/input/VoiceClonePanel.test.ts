import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

const fakeWave = vi.hoisted(() => ({
  on: vi.fn(),
  load: vi.fn(() => Promise.resolve()),
  empty: vi.fn(),
  playPause: vi.fn(),
  destroy: vi.fn(),
  registerPlugin: vi.fn(),
}));

vi.mock('wavesurfer.js', () => ({ default: { create: vi.fn(() => fakeWave) } }));
vi.mock('wavesurfer.js/dist/plugins/record.esm.js', () => ({ default: { create: vi.fn() } }));

import VoiceClonePanel from './VoiceClonePanel.svelte';
import AudioRecorder from './AudioRecorder.svelte';

const baseProps = {
  text: 'Hello',
  language: 'English',
  referenceText: '',
  seed: null,
  referenceAudioUrl: null,
  referenceAudioBlob: null,
  isGenerating: false,
  hasWhisper: false,
  onGenerate: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('VoiceClonePanel low-quality mode (C7)', () => {
  it('shows the store value, including after a remount', () => {
    const first = render(VoiceClonePanel, { props: { ...baseProps, lowQualityMode: true } });
    expect(screen.getByRole('checkbox', { name: /low-quality mode/i })).toBeChecked();
    // The transcript is not needed in low-quality mode.
    expect(document.getElementById('voice-clone-transcript')).toBeDisabled();
    first.unmount();

    // Mode switches remount the panel; it used to come back unticked.
    render(VoiceClonePanel, { props: { ...baseProps, lowQualityMode: true } });
    expect(screen.getByRole('checkbox', { name: /low-quality mode/i })).toBeChecked();
  });

  it('follows the store when a saved voice changes it', async () => {
    const view = render(VoiceClonePanel, { props: { ...baseProps, lowQualityMode: true } });
    await view.rerender({ ...baseProps, lowQualityMode: false });
    expect(screen.getByRole('checkbox', { name: /low-quality mode/i })).not.toBeChecked();
    expect(document.getElementById('voice-clone-transcript')).not.toBeDisabled();
  });

  it('reports a click to the store instead of keeping its own copy', async () => {
    const onLowQualityModeChange = vi.fn();
    render(VoiceClonePanel, { props: { ...baseProps, lowQualityMode: false, onLowQualityModeChange } });
    await fireEvent.click(screen.getByRole('checkbox', { name: /low-quality mode/i }));
    expect(onLowQualityModeChange).toHaveBeenCalledWith(true);
  });
});

describe('AudioRecorder Clear', () => {
  it('tells the parent and does not reload the cleared clip', async () => {
    const onClear = vi.fn();
    render(AudioRecorder, { props: { restoredAudioUrl: 'blob:reference', onClear } });
    // The restored clip is shown once.
    await vi.waitFor(() => expect(fakeWave.load).toHaveBeenCalledWith('blob:reference'));
    expect(fakeWave.load).toHaveBeenCalledTimes(1);

    await fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(fakeWave.empty).toHaveBeenCalled();
    // It used to load the parent's URL straight back.
    expect(fakeWave.load).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
  });

  it('hands the imported file and its URL up together', async () => {
    const onImport = vi.fn();
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:imported');
    const { container } = render(AudioRecorder, { props: { onImport } });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['RIFF'], 'me.wav', { type: 'audio/wav' });
    Object.defineProperty(input, 'files', { value: [file] });

    await fireEvent.change(input);

    // One URL per import: the panel used to create a second one.
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(onImport).toHaveBeenCalledWith(file, 'blob:imported');
    createUrl.mockRestore();
  });
});
