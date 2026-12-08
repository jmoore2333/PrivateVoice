import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import { createWaveSurfer } from '$lib/audio/wavesurfer';
import WaveformPlayer from './WaveformPlayer.svelte';

describe('WaveformPlayer', () => {
  it('loads each URL once, and again only when it changes', async () => {
    vi.mocked(createWaveSurfer).mockClear();
    const view = render(WaveformPlayer, { props: { audioUrl: 'blob:one' } });
    const wave = vi.mocked(createWaveSurfer).mock.results[0].value;
    expect(wave.load).toHaveBeenCalledTimes(1);

    await view.rerender({ audioUrl: 'blob:two' });
    expect(wave.load).toHaveBeenCalledTimes(2);
    expect(wave.load).toHaveBeenLastCalledWith('blob:two');
  });
});
